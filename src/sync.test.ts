import { createServer, type Server } from "node:http";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { bindWebDavTransport, createWebDavSyncProvider } from "./sync";

let server: Server;
let provider: ReturnType<typeof createWebDavSyncProvider>;
let transport: ReturnType<typeof bindWebDavTransport>;
const fetch = vi.fn(globalThis.fetch);
const objects = new Map<string, Buffer>();
const directories = new Set<string>();
const requests: { method: string; path: string; conditional: boolean }[] = [];
let denied = false;
let conflictOnMissingAncestor = false;
let concurrentDirectory: string | undefined;
let unavailable: { method: string; status: number; retryAfter: string; date?: string } | undefined;
beforeEach(async () => {
  objects.clear();
  directories.clear();
  directories.add("/dav");
  requests.length = 0;
  denied = false;
  conflictOnMissingAncestor = false;
  concurrentDirectory = undefined;
  unavailable = undefined;
  fetch.mockClear();
  server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url!, "http://localhost").pathname).replace(
      /\/$/,
      ""
    );
    const end = (status: number) => {
      res.statusCode = status;
      res.end();
    };
    requests.push({
      method: req.method!,
      path: pathname,
      conditional: req.headers["if-none-match"] === "*",
    });
    if (
      denied ||
      req.headers.authorization !== "Basic " + Buffer.from("user:secret").toString("base64")
    )
      return end(401);
    if (unavailable && req.method === unavailable.method) {
      if (unavailable.date) res.setHeader("Date", unavailable.date);
      res.setHeader("Retry-After", unavailable.retryAfter);
      return end(unavailable.status);
    }
    if (req.method === "MKCOL") {
      if (!directories.has(pathname.split("/").slice(0, -1).join("/"))) return end(409);
      if (pathname === concurrentDirectory) directories.add(pathname);
      if (directories.has(pathname)) return end(405);
      directories.add(pathname);
      return end(201);
    }
    if (req.method === "DELETE") {
      if (pathname.endsWith("/denied")) return end(403);
      if (pathname.endsWith("/unsupported")) return end(405);
      return end(objects.delete(pathname) ? 204 : 404);
    }
    if (req.method === "PUT") {
      if (!directories.has(pathname.split("/").slice(0, -1).join("/"))) return end(409);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.headers["if-none-match"] === "*" && objects.has(pathname)) return end(412);
      objects.set(pathname, Buffer.concat(chunks));
      return end(201);
    }
    if (req.method === "PROPFIND") {
      if (
        conflictOnMissingAncestor &&
        !directories.has(pathname.slice(0, pathname.lastIndexOf("/")))
      )
        return end(409);
      if (!objects.has(pathname) && !directories.has(pathname)) return end(404);
      const children =
        req.headers.depth === "0"
          ? []
          : [...directories, ...objects.keys()].filter(
              key => key !== pathname && key.split("/").slice(0, -1).join("/") === pathname
            );
      const xml = [pathname, ...children]
        .map(
          key =>
            `<d:response><d:href>${key.split("/").map(encodeURIComponent).join("/")}</d:href><d:propstat><d:prop><d:resourcetype>${directories.has(key) ? "<d:collection/>" : ""}</d:resourcetype><d:getcontentlength>${objects.get(key)?.length ?? 0}</d:getcontentlength><d:getlastmodified>Sun, 18 Oct 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
        )
        .join("");
      res.writeHead(207, { "Content-Type": "application/xml" });
      return res.end(`<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`);
    }
    if (!objects.has(pathname)) return end(404);
    res.end(objects.get(pathname));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试服务未启动");
  transport = bindWebDavTransport(fetch);
  provider = createWebDavSyncProvider({
    url: `http://127.0.0.1:${address.port}/dav`,
    username: "user",
    password: "secret",
    pathPrefix: "/笔记 folder/",
  });
});
afterEach(async () => {
  transport.dispose();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
it("官方浏览器客户端通过注入fetch创建目录、覆盖写入和读取原始字节", async () => {
  expect(await provider.uploadFile("子目录/a b.bin", new Uint8Array([0, 255]))).toBe(true);
  expect(await provider.downloadFile("子目录/a b.bin")).toEqual(new Uint8Array([0, 255]));
  expect(await provider.fileExists("子目录/a b.bin")).toBe(true);
  expect(await provider.uploadFile("子目录/a b.bin", new Uint8Array([3]))).toBe(true);
  expect(await provider.downloadFile("子目录/a b.bin")).toEqual(new Uint8Array([3]));
  expect(fetch).toHaveBeenCalled();
  expect(requests.some(item => item.method === "MKCOL")).toBe(true);
});
it("412返回false，并发条件创建只有一个成功且不覆盖原内容", async () => {
  const result = await Promise.all(
    [1, 2].map(value => provider.createFileIfAbsent("commit", new Uint8Array([value])))
  );
  expect(result.sort()).toEqual([false, true]);
  const before = await provider.downloadFile("commit");
  expect(await provider.createFileIfAbsent("commit", new Uint8Array([9]))).toBe(false);
  expect(await provider.downloadFile("commit")).toEqual(before);
  expect(requests.filter(item => item.method === "PUT").every(item => item.conditional)).toBe(true);
});
it("递归列举返回相对路径，缺失目录为空", async () => {
  await provider.uploadFile("a.bin", new Uint8Array([1]));
  await provider.uploadFile("nested/b.bin", new Uint8Array([2, 3]));
  expect((await provider.listFiles()).map(file => [file.path, file.size])).toEqual([
    ["a.bin", 1],
    ["nested/b.bin", 2],
  ]);
  expect(await provider.listFiles("nested/b.bin")).toMatchObject([
    { path: "nested/b.bin", size: 2 },
  ]);
  expect(await provider.listFiles("missing")).toEqual([]);
  expect(await provider.fileExists("missing")).toBe(false);
});
it("停用释放宿主传输，再次启用使用新绑定", async () => {
  transport.dispose();
  await expect(provider.fileExists("data")).rejects.toThrow("已停用");
  expect(fetch).not.toHaveBeenCalled();
  transport = bindWebDavTransport(fetch);
  expect(await provider.uploadFile("data", new Uint8Array([1]))).toBe(true);
});

it("认证失败不变成空列表、文件不存在或条件创建冲突", async () => {
  denied = true;
  await expect(provider.listFiles()).rejects.toMatchObject({ status: 401 });
  await expect(provider.fileExists("data")).rejects.toMatchObject({
    status: 401,
  });
  await expect(provider.downloadFile("data")).rejects.toMatchObject({
    status: 401,
  });
  await expect(provider.uploadFile("data", new Uint8Array([1]))).rejects.toMatchObject({
    status: 401,
    message: "REPLICA_HTTP_401",
  });
});

it("并发分片共享目录准备，远端删目录后可按原条件恢复写入", async () => {
  const write = (name: string) => provider.createFileIfAbsent("parts/" + name, new Uint8Array([1]));
  await expect(Promise.all([write("a"), write("b")])).resolves.toEqual([true, true]);
  const paths = requests.filter(entry => entry.method === "PROPFIND").map(entry => entry.path);
  expect(paths).toContain("/dav/笔记 folder/parts");
  expect(new Set(paths).size).toBe(paths.length);
  requests.length = 0;
  expect(await write("c")).toBe(true);
  expect(requests.every(entry => entry.method === "PUT" && entry.conditional)).toBe(true);
  directories.delete("/dav/笔记 folder/parts");
  expect(await write("d")).toBe(true);
  expect(requests.filter(entry => entry.method === "PUT").every(entry => entry.conditional)).toBe(
    true
  );
  expect(await provider.fileExists("parts/d")).toBe(true);
});

it("其他设备抢先建好父目录时继续创建子目录，父目录随后消失也能修复", async () => {
  concurrentDirectory = "/dav/笔记 folder";
  const write = (name: string) => provider.createFileIfAbsent(name, new Uint8Array([3]));
  expect(await write("parts/first")).toBe(true);
  concurrentDirectory = undefined;
  directories.delete("/dav/笔记 folder");
  expect(await write("other/next")).toBe(true);
  expect(await provider.downloadFile("other/next")).toEqual(new Uint8Array([3]));
  expect(requests.filter(item => item.method === "PUT").every(item => item.conditional)).toBe(true);
});

it("父目录存在时不重复提交 409 的条件写入，也不将同名文件当作目录", async () => {
  await provider.uploadFile("parts/first", new Uint8Array([1]));
  requests.length = 0;
  unavailable = { method: "PUT", status: 409, retryAfter: "" };
  await expect(provider.createFileIfAbsent("parts/first", new Uint8Array([2]))).rejects.toThrow(
    "REPLICA_HTTP_409"
  );
  expect(requests.filter(item => item.method === "PUT")).toHaveLength(1);
  unavailable = undefined;
  await expect(
    provider.createFileIfAbsent("parts/first/child", new Uint8Array([4]))
  ).rejects.toThrow("REPLICA_HTTP_409");
  expect(await provider.downloadFile("parts/first")).toEqual(new Uint8Array([1]));
});

it.each(["直接写入", "先查文件", "先列目录"])(
  "上级目录丢失且下级查询返回 409 时可逐级恢复（%s）",
  async mode => {
    const write = () => provider.createFileIfAbsent("parts/day/item", new Uint8Array([5]));
    expect(await write()).toBe(true);
    objects.clear();
    directories.clear();
    directories.add("/dav");
    conflictOnMissingAncestor = true;
    if (mode === "先查文件") expect(await provider.fileExists("parts/day/item")).toBe(false);
    if (mode === "先列目录") expect(await provider.listFiles("parts/day/")).toEqual([]);
    expect(await write()).toBe(true);
    expect(await provider.downloadFile("parts/day/item")).toEqual(new Uint8Array([5]));
    expect(await write()).toBe(false);
  }
);

it("不支持查询目录时保留原写入冲突，不额外重放 PUT", async () => {
  unavailable = { method: "PROPFIND", status: 405, retryAfter: "" };
  await expect(
    provider.createFileIfAbsent("parts/item", new Uint8Array([5]))
  ).rejects.toMatchObject({ status: 409 });
  expect(requests.filter(entry => entry.method === "PUT")).toHaveLength(1);
});

it("服务直接拒绝查询时不能将 409 当成空目录或文件不存在", async () => {
  unavailable = { method: "PROPFIND", status: 409, retryAfter: "" };
  await expect(provider.fileExists("parts/day/item")).rejects.toMatchObject({ status: 409 });
  await expect(provider.listFiles("parts/day/")).rejects.toMatchObject({ status: 409 });
});

it("目录限流后不会补发写请求，重试可恢复并保留上传失败的等待时间", async () => {
  const upload = () => provider.createFileIfAbsent("parts/a", new Uint8Array([1]));
  unavailable = { method: "PROPFIND", status: 429, retryAfter: "180" };
  await expect(upload()).rejects.toMatchObject({
    status: 429,
    message: "REPLICA_HTTP_429: Invalid response: Retry-After=180",
  });
  expect(requests.some(entry => entry.method === "PUT")).toBe(false);
  const now = Date.UTC(2026, 11, 19);
  unavailable = {
    method: "PUT",
    status: 503,
    date: new Date(now).toUTCString(),
    retryAfter: new Date(now + 420000).toUTCString(),
  };
  await expect(upload()).rejects.toMatchObject({
    status: 503,
    message: "REPLICA_HTTP_503: Invalid response: Retry-After=420",
  });
  unavailable = { method: "PROPFIND", status: 503, retryAfter: "invalid" };
  await expect(provider.listFiles()).rejects.toThrow(/^REPLICA_HTTP_503: Invalid response$/);
  unavailable = undefined;
  expect(await upload()).toBe(true);
});

it("建目录时空间不足不会被后续写入的路径错误掩盖，普通写入保留 412", async () => {
  const upload = () => provider.uploadFile("parts/b", new Uint8Array([2]));
  unavailable = { method: "MKCOL", status: 507, retryAfter: "" };
  await expect(upload()).rejects.toThrow(/^REPLICA_HTTP_507$/);
  expect(requests.some(entry => entry.method === "PUT")).toBe(false);
  unavailable = { method: "PUT", status: 412, retryAfter: "" };
  await expect(upload()).rejects.toThrow(/^REPLICA_HTTP_412$/);
});

it("连续分块写入后不保留 MKCOL 和 PUT 的未消费响应", async () => {
  for (let index = 0; index < 24; index++)
    expect(await provider.uploadFile(`parts/${index}.bin`, new Uint8Array([index]))).toBe(true);
  const writes = fetch.mock.calls
    .map((call, index) => ({ method: call[1]?.method, result: fetch.mock.results[index] }))
    .filter(item => item.method === "PUT" || item.method === "MKCOL");
  expect(writes.length).toBeGreaterThanOrEqual(24);
  for (const item of writes) {
    const response = (await item.result.value) as Response;
    if (response.body) expect(response.bodyUsed).toBe(true);
  }
});

it("整批路径验证在首个删除前完成，不能越界或超过 256 项", async () => {
  for (const name of ["../x", "a/./b", "/x", "x/", "a//b", "a\\b", "%2e%2e/x", "x\0"]) {
    await expect(provider.deleteObjects(["safe", name])).rejects.toThrow("REPLICA_DELETE_INVALID");
  }
  await expect(
    provider.deleteObjects(Array.from({ length: 257 }, (_, i) => String(i)))
  ).rejects.toThrow("REPLICA_DELETE_INVALID");
  expect(requests).toEqual([]);
});

it("删除指定文件和缺失文件，保留同目录其他文件，权限不足时拒绝回执", async () => {
  await provider.uploadFile("folder/a", new Uint8Array([1]));
  await provider.uploadFile("folder/b", new Uint8Array([2]));
  expect(await provider.deleteObjects(["folder/a", "missing"])).toEqual({
    deleted: ["folder/a", "missing"],
  });
  expect(await provider.fileExists("folder/a")).toBe(false);
  expect(await provider.downloadFile("folder/b")).toEqual(new Uint8Array([2]));
  await expect(provider.deleteObjects(["folder"])).rejects.toThrow("REPLICA_DELETE_INVALID");
  for (const name of ["denied", "unsupported"]) {
    await provider.uploadFile(name, new Uint8Array([3]));
    await expect(provider.deleteObjects([name])).rejects.toThrow("REPLICA_DELETE_FORBIDDEN");
    expect(await provider.fileExists(name)).toBe(true);
  }
});

it("归属到期后不再通过共享上传通道补发 PUT", async () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试服务未启动");
  const controller = new AbortController();
  const scoped = createWebDavSyncProvider(
    {
      url: `http://127.0.0.1:${address.port}/dav`,
      username: "user",
      password: "secret",
    },
    async (input, init) => {
      controller.signal.throwIfAborted();
      const response = await fetch(input, init);
      if (init?.method === "MKCOL") controller.abort();
      return response;
    }
  );
  expect(await scoped.createFileIfAbsent("nested/object", new Uint8Array([1]))).toBe(false);
  expect(directories.has("/dav/nested")).toBe(true);
  expect(requests.some(item => item.method === "PUT")).toBe(false);
  expect(await provider.uploadFile("independent", new Uint8Array([2]))).toBe(true);
});
