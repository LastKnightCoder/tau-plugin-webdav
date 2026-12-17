import { createClient, getPatcher, type WebDAVClient } from "webdav";
import type { JsonValue, RemoteFileInfo, SyncProvider } from "@tau/plugins/sync";

function deletionNames(names: readonly string[], prefix: string) {
  if (!Array.isArray(names) || names.length > 256 || new Set(names).size !== names.length)
    throw new Error("REPLICA_DELETE_INVALID");
  for (const name of prefix ? [prefix, ...names] : names) {
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 4096 ||
      /[\\:%?#\u0000-\u001f\u007f]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")
    )
      throw new Error("REPLICA_DELETE_INVALID");
  }
  return [...names];
}

interface Config {
  url: string;
  username: string;
  password: string;
  pathPrefix: string;
}

// WebDAV 的 fetch 补丁是插件级的，用每个客户端自带的 signal 区分并发会话。
const sessionFetches = new WeakMap<AbortSignal, typeof globalThis.fetch>();

// SDK随插件独立打包，此扩展只作用于本插件的客户端实例。
export function bindWebDavTransport(fetch: typeof globalThis.fetch) {
  const patcher = getPatcher();
  let activeFetch: typeof fetch | undefined = fetch;
  patcher.patch("fetch", async (input, init) => {
    if (!activeFetch) throw new Error("WebDAV插件已停用");
    const signal = (init as RequestInit | undefined)?.signal;
    const execute = (signal && sessionFetches.get(signal)) || activeFetch;
    const response = await execute(input as RequestInfo, init as RequestInit);
    const method = String((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
    if (method === "DELETE" && response.status === 207) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("REPLICA_DELETE_UNCONFIRMED");
    }
    if (response.status >= 400 || ["PUT", "MKCOL", "DELETE"].includes(method))
      await response.body?.cancel().catch(() => undefined);
    return response;
  });
  return {
    dispose: () => {
      activeFetch = undefined;
    },
  };
}

function parse(value: JsonValue): Config {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("WebDAV配置无效");
  const text = (key: string) => {
    const field = value[key];
    if (typeof field !== "string" || !field) throw new Error("请填写WebDAV地址、用户名和密码");
    return field;
  };
  return {
    url: text("url"),
    username: text("username"),
    password: text("password"),
    pathPrefix: typeof value.pathPrefix === "string" ? value.pathPrefix : "",
  };
}

class WebDavSyncProvider implements SyncProvider {
  private readonly client: WebDAVClient;
  private readonly prefix: string;

  private readonly signal = new AbortController().signal;

  constructor(config: Config, sessionFetch?: typeof globalThis.fetch) {
    if (sessionFetch) sessionFetches.set(this.signal, sessionFetch);
    this.client = createClient(config.url, {
      username: config.username,
      password: config.password,
    });
    this.prefix = config.pathPrefix.replace(/^\/+|\/+$/g, "");
  }

  private path(name: string) {
    return (
      "/" + [this.prefix, name.replace(/^\/+/, "")].filter(Boolean).join("/").replace(/\/+/g, "/")
    );
  }

  private async put(name: string, content: Uint8Array, createOnly: boolean) {
    const remotePath = this.path(name);
    const directory = remotePath.split("/").slice(0, -1).join("/") || "/";
    if (directory !== "/") {
      try {
        // SDK 的递归建目录会丢失内部 stat 的 signal。
        let path = "";
        for (const segment of directory.split("/").filter(Boolean)) {
          path += "/" + segment;
          try {
            if ((await this.stat(path)).type !== "directory") break;
          } catch (error) {
            if (!(error && typeof error === "object" && Reflect.get(error, "status") === 404)) throw error;
            await this.client.createDirectory(path, { signal: this.signal });
          }
        }
      } catch {
        // 保留原上传行为：目录创建失败后仍由PUT确认是否可写。
      }
    }
    return this.client.putFileContents(remotePath, new Uint8Array(content).buffer, {
      signal: this.signal,
      contentLength: content.byteLength,
      overwrite: !createOnly,
      ...(createOnly ? { headers: { "If-None-Match": "*" } } : {}),
    });
  }

  async uploadFile(name: string, content: Uint8Array) {
    try {
      return await this.put(name, content, false);
    } catch {
      return false;
    }
  }

  async createFileIfAbsent(name: string, content: Uint8Array) {
    try {
      return await this.put(name, content, true);
    } catch {
      return false;
    }
  }

  private async stat(path: string) {
    const result = await this.client.stat(path, { signal: this.signal });
    return "data" in result ? result.data : result;
  }
  private async remove(name: string) {
    const path = this.path(name);
    try {
      // WebDAV DELETE 对集合会递归生效，只允许目标为文件。
      const entry = await this.stat(path);
      if (entry.type !== "file") throw new Error("REPLICA_DELETE_INVALID");
      await this.client.deleteFile(path, { signal: this.signal });
    } catch (error) {
      const status = error && typeof error === "object" ? Reflect.get(error, "status") : undefined;
      if (status === 404) return;
      if (status === 403 || status === 405) throw new Error("REPLICA_DELETE_FORBIDDEN");
      throw error;
    }
  }
  async deleteObjects(names: readonly string[]) {
    const deleted = deletionNames(names, this.prefix);
    for (let offset = 0; offset < deleted.length; offset += 4) {
      const batch = await Promise.allSettled(
        deleted.slice(offset, offset + 4).map(name => this.remove(name))
      );
      const errors = batch.filter(result => result.status === "rejected");
      if (errors.length)
        throw (
          errors.find(item => item.reason?.message === "REPLICA_DELETE_FORBIDDEN") ?? errors[0]
        ).reason;
    }
    return { deleted };
  }
  async downloadFile(name: string): Promise<Uint8Array> {
    const content = await this.client.getFileContents(this.path(name), { signal: this.signal });
    if (content instanceof ArrayBuffer) return new Uint8Array(content);
    if (ArrayBuffer.isView(content))
      return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    if (typeof content === "string") return new TextEncoder().encode(content);
    throw new Error("WebDAV返回了不支持的文件内容");
  }

  fileExists(name: string) {
    return this.stat(this.path(name)).then(
      entry => entry.type === "file",
      (error: unknown) => {
        if (error && typeof error === "object" && Reflect.get(error, "status") === 404)
          return false;
        throw error;
      }
    );
  }

  async listFiles(prefix = ""): Promise<RemoteFileInfo[]> {
    const base = this.path(prefix).replace(/\/+$/, "") + "/";
    // 不带末尾斜杠的前缀也可能是宿主用于查重的完整对象名。
    if (prefix && !prefix.endsWith("/")) {
      try {
        const item = await this.stat(this.path(prefix));
        if (item.type === "file")
          return [
            {
              name: item.basename,
              path: prefix,
              size: Number(item.size || 0),
              lastModified: item.lastmod ? new Date(item.lastmod).getTime() : undefined,
            },
          ];
      } catch (error) {
        if (error && typeof error === "object" && Reflect.get(error, "status") === 404) return [];
        throw error;
      }
    }
    const queue = [base];
    const visited = new Set<string>();
    const files: RemoteFileInfo[] = [];
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      try {
        const contents = await this.client.getDirectoryContents(current, { signal: this.signal });
        for (const item of contents) {
          if (
            !item.filename.startsWith(base) ||
            item.filename.split("/").some(part => part === "." || part === "..")
          )
            continue;
          if (item.type === "directory") {
            queue.push(item.filename);
          } else if (item.type === "file") {
            const fullPath = item.filename.replace(/^\/+/, "");
            const relativePath =
              this.prefix && fullPath.startsWith(this.prefix + "/")
                ? fullPath.slice(this.prefix.length + 1)
                : fullPath;
            files.push({
              name: relativePath.split("/").pop() || item.basename,
              path: relativePath,
              size: Number(item.size || 0),
              lastModified: item.lastmod ? new Date(item.lastmod).getTime() : undefined,
            });
          }
        }
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "status" in error &&
          error.status === 404
        )
          continue;
        throw error;
      }
    }
    return files;
  }
}

export function createWebDavSyncProvider(config: JsonValue, sessionFetch?: typeof globalThis.fetch) {
  return new WebDavSyncProvider(parse(config), sessionFetch);
}
