import type {
  RequestUrlParam,
  RequestUrlResponse,
  SecretStorage,
} from "obsidian";
import {
  ensure,
  Failure,
  TransmissionFailure,
  UserStop,
  hasControl,
  isRecord,
  uuid,
  validId,
} from "../core";

export type Request = (p: RequestUrlParam) => Promise<
  Pick<RequestUrlResponse, "arrayBuffer" | "status" | "headers"> & {
    json: unknown;
  }
>;
type Params = Record<string, string>;
function checkAuthQuery(url: URL, verification = false) {
  const allowed = (key: string) => {
    if (
      /^(?:(?:client|app)_?secret|secret|refresh_?token|code|device_?code|user_?code|client_?id|app_?key)$/i.test(
        key,
      )
    )
      return false;
    return !verification || !/^access_?token$/i.test(key);
  };
  url.searchParams.forEach((_, key) =>
    ensure(allowed(key), "授权参数只能通过表单发送。"),
  );
  if (verification) ensure(!url.hash, "授权地址包含意外参数，请重新连接。");
  return url;
}
export function trusted(link: unknown) {
  ensure(typeof link === "string", "百度没有返回链接。");
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Failure("百度链接无效。");
  }
  ensure(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      /(^|\.)baidu\.com$/i.test(url.hostname),
    "拒绝使用不受信任的百度链接。",
  );
  return url;
}
export function validateRoot(path: string) {
  ensure(
    typeof path === "string" &&
      !hasControl(path) &&
      /^\/apps\/[^/\\\x7f?#%:]{1,100}$/.test(path) &&
      path.slice(6).trim() === path.slice(6) &&
      !/^\.{1,2}$/.test(path.slice(6)) &&
      path === path.normalize("NFC"),
    "请填写实际分配的应用目录，格式为 /apps/应用目录名。",
  );
  return path;
}
export class ApiError extends Failure {
  constructor(readonly code: number) {
    const hints: Record<number, string> = {
      [-6]: "登录失效，请断开后重新授权。",
      [-7]: "应用目录或权限不正确。",
      [-8]: "目标已存在，未覆盖。",
      [-9]: "目录或文件不存在，请核对应用目录或刷新列表。",
      [-10]: "空间不足，请检查百度网盘。",
      111: "百度返回异常，请核对授权，稍后重试。",
      31034: "请求过于频繁，请稍后再试。",
      31190: "网盘空间不足。",
      110: "授权无效，请重新连接。",
      429: "请求过于频繁，请稍后再试。",
    };
    super(
      "百度错误 " +
        code +
        "。" +
        (hints[code] ?? "请检查网络、授权和应用目录。"),
    );
  }
}
export class AuthorizationFailure extends Failure {}
export class ReadFailure extends Failure {}
export class ReadResponseError extends ReadFailure {}
// A missing direct link may be refreshed once by Drive. A second miss
// must not retry the whole job or imply that a remote file was deleted.
export class UnavailableLink extends Failure {}
export class ReadsBusy extends ReadFailure {
  constructor() {
    super(
      "已有 3 个网盘读取请求仍未返回。请检查网络，等待请求结束后重试；若持续无响应，请保存笔记并重启 Obsidian。",
    );
  }
}
// Track the native promise, not the shorter timeout/dialog lifetime.
export class ReadSlots {
  private pending = 0;
  async start(send: () => ReturnType<Request>) {
    if (this.pending >= 3) throw new ReadsBusy();
    this.pending++;
    try {
      return await send();
    } finally {
      this.pending--;
    }
  }
}
export class ReadTimeout extends ReadFailure {
  constructor() {
    super("读取网盘超时，本轮未完成。请检查网络连接。");
  }
}
export class Http {
  // Only a fresh directory response can authorize time-based maintenance.
  listedAt?: number;
  constructor(
    private send: Request,
    readonly guard: () => void,
    private waitForRead?: (request: ReturnType<Request>) => ReturnType<Request>,
    private slots?: ReadSlots,
    private beforeRequest?: () => void,
  ) {}
  // Only direct file downloads and explicitly identified queries may detach.
  // Never detach a write or an OAuth exchange that may rotate credentials.
  async download(url: URL, range?: string) {
    const result = await this.raw(
      trusted(url.href),
      undefined,
      undefined,
      true,
      true,
      range,
    );
    this.guard();
    if (result.status === 404)
      throw new UnavailableLink(
        "网盘下载链接无法读取，状态码 404。请稍后重新核验。",
      );
    if (result.status >= 500 && result.status < 600)
      throw new ReadResponseError(
        "网盘读取暂时失败，状态码 " + result.status + "。",
      );
    return result;
  }
  private async raw(
    url: URL,
    body?: string | ArrayBuffer,
    contentType?: string,
    readOnly = false,
    noCache = false,
    range?: string,
  ) {
    this.guard();
    // A network policy gates dispatch, not storing a rotated OAuth token
    // returned by an already dispatched refresh.
    this.beforeRequest?.();
    let res;
    try {
      const send = () =>
        this.send({
          url: url.href,
          method: body === undefined ? "GET" : "POST",
          headers: {
            "User-Agent": "pan.baidu.com",
            ...(range ? { Range: range, "Accept-Encoding": "identity" } : {}),
            ...(noCache ? { "Cache-Control": "no-cache, no-store" } : {}),
          },
          body,
          contentType,
          throw: false,
        });
      const request =
        readOnly && body === undefined && this.slots
          ? this.slots.start(send)
          : send();
      res = await (readOnly && body === undefined && this.waitForRead
        ? this.waitForRead(request)
        : request);
    } catch (error) {
      if (
        error instanceof ReadTimeout ||
        error instanceof ReadsBusy ||
        error instanceof UserStop
      )
        throw error;
      if (readOnly && body === undefined)
        throw new ReadFailure("网络请求未完成，读取网盘失败。请检查网络连接。");
      throw new TransmissionFailure(
        "网络请求未完成。请检查连接；如已上传，请重新查看同步差异核对结果。",
      );
    }
    if (res.status === 429) throw new ApiError(429);
    if (!readOnly && [408, 502, 503, 504].includes(res.status))
      throw new ApiError(res.status);
    // Preserve rate limits received during a foreground transition. Never
    // apply any successful response until the normal guard has passed.
    if (!readOnly || body !== undefined) this.guard();
    if (
      readOnly &&
      body === undefined &&
      [408, 502, 503, 504].includes(res.status)
    )
      throw new ReadResponseError("网盘暂时无法读取，请稍后再试。");
    return res;
  }
  async call(
    base: string,
    params: Params,
    body?: string | ArrayBuffer,
    contentType?: string,
  ) {
    const url = trusted(base);
    for (const [key, val] of Object.entries(params))
      url.searchParams.set(key, val);
    checkAuthQuery(url, url.origin === "https://openapi.baidu.com");
    // A previous page may predate a concurrent commit. Give every mutable
    // listing a distinct request URI, never a signed link, write or OAuth call.
    const listing =
      body === undefined &&
      url.origin === "https://pan.baidu.com" &&
      url.pathname === "/rest/2.0/xpan/file" &&
      params.method === "list";
    if (listing) url.searchParams.set("_", uuid());
    const query =
      listing ||
      (url.origin === "https://pan.baidu.com" &&
        ((url.pathname === "/rest/2.0/xpan/nas" && params.method === "uinfo") ||
          (url.pathname === "/api/quota" && body === undefined) ||
          (url.pathname === "/rest/2.0/xpan/multimedia" &&
            params.method === "filemetas")));
    const response = await this.raw(
      url,
      body,
      contentType,
      query,
      listing || (query && params.method === "filemetas"),
    );
    let data: unknown;
    try {
      data = response.json;
    } catch {
      throw new Failure("百度响应异常，请检查网络后重试。");
    }
    ensure(isRecord(data), "百度响应异常。");
    if (data.error != null) {
      ensure(nonempty(data.error), "百度响应异常。");
      const messages: Params = {
        authorization_pending: "请在百度页面完成授权后再检查。",
        slow_down: "检查过快，请稍后再试。",
        expired_token: "授权码过期，请重新连接。",
        access_denied: "授权被拒绝，请重新连接。",
        invalid_client: "请核对 App Key 与 App Secret。",
        invalid_grant: "授权已过期，请重新连接。",
      };
      if (
        ["invalid_grant", "invalid_client", "access_denied"].includes(
          data.error,
        )
      )
        throw new AuthorizationFailure(messages[data.error]);
      throw new Failure(
        Object.hasOwnProperty.call(messages, data.error)
          ? messages[data.error]
          : "百度授权失败，请检查应用凭证或重新连接。",
      );
    }
    for (const code of [data.errno, data.error_code]) {
      if (code !== undefined && code !== 0) {
        ensure(
          typeof code === "number" && Number.isSafeInteger(code),
          "百度响应异常。",
        );
        throw new ApiError(code);
      }
    }
    if (response.status < 200 || response.status >= 300)
      throw new ApiError(response.status);
    if (listing) {
      const stamp = Object.entries(response.headers ?? {}).find(
        ([k]) => k.toLowerCase() === "date",
      )?.[1];
      const time = stamp && Date.parse(stamp);
      this.listedAt =
        typeof time === "number" && Number.isSafeInteger(time) && time > 0
          ? time
          : undefined;
    }
    if (query && body === undefined) this.guard();
    return data;
  }
}
export type Config = { key: string; secret: string; root: string };
type Session = Config & {
  access: string;
  refresh: string;
  expires: number;
  id: string;
  owner: string;
};
const storageKey = "baidu-vault-sync-private-v1";
const oauth = "https://openapi.baidu.com/oauth/2.0/";
const nonempty = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;
function config(c: unknown): asserts c is Config & Record<string, unknown> {
  ensure(
    isRecord(c) && nonempty(c.key) && nonempty(c.secret),
    "请填写 App Key 和 App Secret。",
  );
  ensure(typeof c.root === "string", "应用目录格式错误。");
  validateRoot(c.root);
}
function validateSession(s: unknown): asserts s is Session {
  config(s);
  ensure(
    validId(s.id) &&
      nonempty(s.owner) &&
      nonempty(s.access) &&
      nonempty(s.refresh) &&
      typeof s.expires === "number" &&
      Number.isFinite(s.expires),
  );
}
const validDuration = (value: unknown): value is number =>
  typeof value === "number" &&
  value > 0 &&
  Number.isSafeInteger(value) &&
  Number.isSafeInteger(value * 1000 + Date.now());
function tokens(data: Record<string, unknown>) {
  ensure(
    nonempty(data.access_token) &&
      nonempty(data.refresh_token) &&
      validDuration(data.expires_in),
    "百度未返回完整授权信息，请重新连接。",
  );
  ensure(
    nonempty(data.scope) && data.scope.split(/[\s,]+/).includes("netdisk"),
    "未获得网盘权限，请检查应用权限。",
  );
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000,
  };
}
export class Account {
  private authorize(endpoint: "device/code" | "token", params: Params) {
    return this.http.call(
      oauth + endpoint,
      {},
      new URLSearchParams(params).toString(),
      "application/x-www-form-urlencoded",
    );
  }
  private readonly slot: string;
  constructor(
    private storage: Pick<SecretStorage, "getSecret" | "setSecret">,
    readonly http: Http,
    instance: string,
  ) {
    ensure(validId(instance));
    this.slot = storageKey + "-" + instance;
  }
  private store(value: string) {
    this.http.guard();
    try {
      this.storage.setSecret(this.slot, value);
      ensure((this.storage.getSecret(this.slot) ?? "") === value);
    } catch {
      throw new Failure("无法验证本机凭证存储，请检查 Obsidian 版本及权限。");
    }
  }
  clear() {
    this.store("");
  }
  load() {
    const raw = this.storage.getSecret(this.slot);
    if (!raw) return;
    try {
      const s: unknown = JSON.parse(raw);
      validateSession(s);
      return s;
    } catch {
      throw new Failure("本机连接记录损坏，请清除后重新授权。");
    }
  }
  async begin(c: Config) {
    config(c);
    const d = await this.authorize("device/code", {
      client_id: c.key,
      response_type: "device_code",
      scope: "basic,netdisk",
    });
    ensure(
      nonempty(d.device_code) &&
        nonempty(d.user_code) &&
        validDuration(d.expires_in),
    );
    return {
      code: d.device_code,
      user: d.user_code,
      url: checkAuthQuery(trusted(d.verification_url), true).href,
      until: Date.now() + 1000 * d.expires_in,
      wait: 1000 * (validDuration(d.interval) ? d.interval : 5),
      next: 0,
    };
  }
  async finish(
    c: Config,
    p: Awaited<ReturnType<Account["begin"]>>,
    renew?: string,
  ) {
    config(c);
    ensure(Date.now() < p.until, "授权码过期，请重新连接。");
    ensure(Date.now() >= p.next, "请稍后再检查授权。");
    p.next = Date.now() + p.wait;
    const data = await this.authorize("token", {
      grant_type: "device_token",
      code: p.code,
      client_id: c.key,
      client_secret: c.secret,
    });
    const t = tokens(data);
    const owner = await this.user(t.access);
    const previous = this.load();
    if (renew)
      ensure(
        previous &&
          previous.id === renew &&
          c.key === previous.key &&
          previous.root === c.root &&
          owner.id === previous.owner,
        "当前应用、根目录或百度账号与原绑定不一致，原凭证已保留。",
      );
    else ensure(!previous, "已有授权记录，请核对设备。");
    const session = { ...c, ...t, owner: owner.id, id: renew ?? uuid() };
    this.store(JSON.stringify(session));
    return owner.name;
  }
  private async user(access: string) {
    const u = await this.http.call("https://pan.baidu.com/rest/2.0/xpan/nas", {
      method: "uinfo",
      vip_version: "v2",
      access_token: access,
    });
    ensure(
      (typeof u.uk === "string" ||
        (typeof u.uk === "number" && Number.isSafeInteger(u.uk))) &&
        /^[1-9]\d*$/.test(String(u.uk)),
      "无法识别百度账号，请重新授权。",
    );
    return {
      id: String(u.uk),
      name: nonempty(u.netdisk_name) ? u.netdisk_name : "百度网盘账号",
    };
  }
  async connect(expectedDevice?: string) {
    const s = this.load();
    ensure(s, "请先连接百度网盘。");
    ensure(
      expectedDevice === undefined || s.id === expectedDevice,
      "授权与原绑定设备不符，请核对本地库和账号。",
    );
    if (Date.now() + 120000 >= s.expires) {
      const data = await this.authorize("token", {
        grant_type: "refresh_token",
        refresh_token: s.refresh,
        client_id: s.key,
        client_secret: s.secret,
      });
      Object.assign(s, tokens(data));
      this.store(JSON.stringify(s));
    }
    return this.verified(s);
  }
  private async verified(s: Session) {
    const owner = await this.user(s.access);
    ensure(owner.id === s.owner, "百度账号已变化，停止传输。请重新授权。");
    return { access: s.access, root: s.root, id: s.id, name: owner.name };
  }
}
