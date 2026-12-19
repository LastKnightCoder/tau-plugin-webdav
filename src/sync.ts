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

function httpError(status: number, headers?: Headers) {
  const value = headers?.get("Retry-After")?.trim();
  let seconds = 0;
  if (value && (status === 429 || status === 503)) {
    if (/^\d+$/.test(value)) seconds = Number(value);
    else if (/GMT$/i.test(value)) {
      // 服务器与手机时钟可能不一致，优先用同一响应的服务端时间。
      const serverDate = Date.parse(headers?.get("Date") ?? "");
      const now = Number.isFinite(serverDate) ? serverDate : Date.now();
      seconds = Math.ceil((Date.parse(value) - now) / 1000);
    }
  }
  // 跨进程只传状态码和有效等待时间，避免带出响应正文和地址。
  const hint = Number.isSafeInteger(seconds) && seconds > 0 ? `: Retry-After=${seconds}` : "";
  // 旧宿主用 WebDAV SDK 的 Invalid response 前缀识别不应快速重放的请求。
  const reason = status === 429 || status === 503 ? ": Invalid response" : "";
  return Object.assign(new Error(`REPLICA_HTTP_${status}${reason}${hint}`), { status });
}

function parentPath(path: string) {
  const normalized = path.replace(/\/+$/, "");
  return normalized.slice(0, normalized.lastIndexOf("/"));
}

function statusOf(error: unknown) {
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number")
    return error.status;
  return undefined;
}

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
    if (response.status >= 400) {
      // 只有条件创建冲突才由 SDK 转为 false，交给宿主回读比对。
      if (
        response.status === 412 &&
        method === "PUT" &&
        new Headers((init as RequestInit).headers).get("If-None-Match") === "*"
      )
        return response;
      throw httpError(response.status, response.headers);
    }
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
  private readonly directories = new Map<string, Promise<void>>();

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

  private async directoryExists(path: string) {
    try {
      if ((await this.stat(path)).type !== "directory") throw httpError(409);
      return true;
    } catch (error) {
      if (statusOf(error) === 404) return false;
      throw error;
    }
  }

  private async missingAncestor(parent: string) {
    // 有的服务只对第一层缺失目录返回 404，更深层统一返回 409。
    while (parent) {
      try {
        if (await this.directoryExists(parent)) return false;
        for (const path of this.directories.keys()) {
          if (path === parent || path.startsWith(parent + "/")) this.directories.delete(path);
        }
        return true;
      } catch (error) {
        this.directories.delete(parent);
        const status = statusOf(error);
        if (status === 403 || status === 405 || status === 501) return false;
        if (status !== 409) throw error;
        parent = parentPath(parent);
      }
    }
    return false;
  }

  private async missingObject(path: string, error: unknown) {
    const status = statusOf(error);
    return status === 404 || (status === 409 && (await this.missingAncestor(parentPath(path))));
  }

  private async prepareDirectory(path: string) {
    if (await this.directoryExists(path)) return;
    try {
      await this.client.createDirectory(path, { signal: this.signal });
    } catch (error) {
      // 查询和创建之间另一台设备可能已建好目录，仍须确认同名对象的类型。
      const status = statusOf(error);
      if ((status === 405 || status === 409) && (await this.directoryExists(path))) return;
      throw error;
    }
  }

  private ensureDirectory(path: string) {
    const existing = this.directories.get(path);
    if (existing) return existing;
    const task = this.prepareDirectory(path).catch(error => {
      if (this.directories.get(path) === task) this.directories.delete(path);
      throw error;
    });
    if (this.directories.size >= 512) {
      const oldest = this.directories.keys().next().value;
      if (oldest !== undefined) this.directories.delete(oldest);
    }
    this.directories.set(path, task);
    return task;
  }

  private async put(name: string, content: Uint8Array, createOnly: boolean) {
    const remotePath = this.path(name);
    const directory = parentPath(remotePath);
    const segments = directory.split("/").filter(Boolean);
    const bytes = new Uint8Array(content).buffer;
    for (let attempt = 0; ; attempt++) {
      let parent = "";
      try {
        for (const segment of segments) {
          const path = parent + "/" + segment;
          try {
            await this.ensureDirectory(path);
          } catch (error) {
            // 部分服务允许 PUT 却不支持目录查询或创建。
            const status = statusOf(error);
            if (status === 403 || status === 405 || status === 501) break;
            throw error;
          }
          parent = path;
        }
        parent = directory;
        return await this.client.putFileContents(remotePath, bytes, {
          signal: this.signal,
          contentLength: content.byteLength,
          overwrite: !createOnly,
          ...(createOnly ? { headers: { "If-None-Match": "*" } } : {}),
        });
      } catch (error) {
        const status = statusOf(error);
        if (!status) return false;
        if (attempt || !parent || (status !== 404 && status !== 409)) throw error;
        // 只在确认父目录已丢失时补建并按原条件重试一次。
        if (!(await this.missingAncestor(parent))) throw error;
      }
    }
  }

  uploadFile(name: string, content: Uint8Array) {
    return this.put(name, content, false);
  }

  createFileIfAbsent(name: string, content: Uint8Array) {
    return this.put(name, content, true);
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
      const status = statusOf(error);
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

  async fileExists(name: string) {
    const path = this.path(name);
    try {
      return (await this.stat(path)).type === "file";
    } catch (error) {
      if (await this.missingObject(path, error)) return false;
      throw error;
    }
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
        if (await this.missingObject(base, error)) return [];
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
        if (await this.missingObject(current, error)) continue;
        throw error;
      }
    }
    return files;
  }
}

export function createWebDavSyncProvider(
  config: JsonValue,
  sessionFetch?: typeof globalThis.fetch
) {
  return new WebDavSyncProvider(parse(config), sessionFetch);
}
