/**
 * 模块职责：前瞻直播兑换码 —— 取官方直播间当期发的那几个兑换码
 * 依赖方向：依赖 @yunzai-ng/types 的 HttpClient 与 Logger；不碰凭据、不碰设备
 * 生命周期：长驻，自带一份短缓存
 * 注意事项：活动 ID 随版本变；先取官方动态里的直播间链接，再查本游戏导航。不要把其他活动的 ID 当成直播场次。
 */
import type { HttpClient, Logger } from "@yunzai-ng/types"
import type { GameKey } from "../core/region.js"

/** 三游戏的米游社官方发布账号，不是玩家的游戏 UID */
const OFFICIAL_UID: Readonly<Record<GameKey, string>> = { gs: "75276539", sr: "80823548", zzz: "152039148" }

/** 社区首页，官方动态没有可用场次时查询 */
const HUB_HOST = "https://bbs-api.miyoushe.com/apihub/api/home/new"

/** 直播场次信息 */
const INDEX_URL = "https://api-takumi.mihoyo.com/event/miyolive/index"

/** 兑换码本体 */
const CODE_URL = "https://api-takumi-static.mihoyo.com/event/miyolive/refreshCode"

/** 各游戏在社区里的版块号 */
const GIDS: Readonly<Record<GameKey, number>> = { gs: 2, sr: 6, zzz: 8 }

/** 缓存有效期 */
const TTL_MS = 10 * 60 * 1000

/** 接口返回的统一外壳 */
interface Envelope<T> {
  /** 返回码 */
  retcode?: number
  /** 提示 */
  message?: string
  /** 数据 */
  data?: T | null
}

/** 社区首页里的一项导航 */
interface HubNav {
  /** 名称 */
  name?: string
  /** 跳转地址，`act_id` 就在它的 query 里 */
  app_path?: string
}

/** 直播场次 */
interface LiveRaw {
  /** 取兑换码要用的版本号 */
  code_ver?: string
  /** 标题，形如「3.4版本前瞻特别直播」 */
  title?: string
  /** 距开播剩余秒数 */
  remain?: number
  /** 是否已结束 */
  is_end?: boolean
  /** 开播时刻，形如 `2026-09-12 19:00:00`（东八区） */
  start?: string
}

/** 一个兑换码 */
export interface LiveCode {
  /** 这个码给什么，官方原文里带 HTML 标记，此处已剥掉 */
  items: string
  /** 码本体；直播还没放出这一个时为空串 */
  code: string
}

/** 一次查询的结果 */
export type LiveCodeResult =
  | {
      /** 成功 */
      ok: true
      /** 直播标题 */
      title: string
      /** 兑换码，可能有尚未放出的（`code` 为空串） */
      codes: LiveCode[]
      /** 直播还没开始时给出开播时刻，已开播或已结束时为空串 */
      startAt: string
    }
  | {
      /** 失败 */
      ok: false
      /** 可直接展示的原因 */
      message: string
    }

/** 构造参数 */
export interface LiveCodeOptions {
  /** HTTP 客户端 */
  http: HttpClient
  /** 日志器 */
  logger: Logger
  /** 当前时间，测试注入 */
  now?: () => number
}

/** 缓存的一项 */
interface Cached {
  /** 结果 */
  value: LiveCodeResult
  /** 存入时刻 */
  at: number
}

/** 前瞻直播兑换码服务 */
export class LiveCodeService {
  readonly #http: HttpClient
  readonly #logger: Logger
  readonly #now: () => number
  readonly #cache = new Map<GameKey, Cached>()

  /**
   * @param opts 构造参数
   */
  constructor(opts: LiveCodeOptions) {
    this.#http = opts.http
    this.#logger = opts.logger
    this.#now = opts.now ?? ((): number => Date.now())
  }

  /**
   * 发一个请求并取回信封
   * @param url 地址
   * @param actId 活动 id，随请求头带上；不需要时给空串
   * @returns 信封；网络层失败时 undefined
   */
  async #call<T>(url: string, actId = ""): Promise<Envelope<T> | undefined> {
    try {
      const res = await this.#http.request<Envelope<T>>(url, {
        method: "GET",
        responseType: "json",
        headers: actId ? { "x-rpc-act_id": actId } : {}
      })
      if (res.status !== 200) {
        this.#logger.warn(`[米游社][前瞻兑换码] HTTP ${res.status}`)
        return undefined
      }
      return res.data
    } catch (err) {
      this.#logger.warn(`[米游社][前瞻兑换码] 请求失败：${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  }

  /**
   * 从本游戏官方动态中找最近发布的直播间。
   * @param game 游戏
   * @returns 直播活动 ID；没有链接时为空串
   */
  async #postActId(game: GameKey): Promise<string> {
    const url = `https://bbs-api.mihoyo.com/painter/api/user_instant/list?offset=0&size=20&uid=${OFFICIAL_UID[game]}`
    const res = await this.#call<{ list?: { post?: { post?: { structured_content?: string } } }[] }>(url)
    if (res?.retcode !== 0) return ""
    for (const item of res.data?.list ?? []) {
      const text = item?.post?.post?.structured_content
      if (typeof text !== "string") continue
      const id = /"link"\s*:\s*"https:\/\/webstatic\.mihoyo\.com\/bbs\/event\/live\/index\.html\?act_id=([a-zA-Z0-9_-]+)/.exec(text)?.[1]
      if (id) return id
    }
    return ""
  }

  /**
   * 从社区首页的前瞻入口取场次。
   * @param game 游戏
   * @returns 活动 ID；没有入口时为空串
   */
  async #navActId(game: GameKey): Promise<string> {
    const res = await this.#call<{ navigator?: HubNav[] }>(`${HUB_HOST}?gids=${GIDS[game]}&parts=1%2C3%2C4`)
    if (res?.retcode !== 0) return ""
    for (const nav of res.data?.navigator ?? []) {
      if (!/前瞻|特别节目/.test(nav?.name ?? "")) continue
      const id = /[?&]act_id=([a-zA-Z0-9_-]+)(?:[&#]|$)/.exec(nav.app_path ?? "")?.[1]
      if (id) return id
    }
    return ""
  }

  /**
   * 取直播场次
   * @param actId 活动 id
   * @returns 场次；取不到时 undefined
   */
  async #live(actId: string): Promise<LiveRaw | undefined> {
    const res = await this.#call<{ live?: LiveRaw }>(INDEX_URL, actId)
    if (res?.retcode !== 0) return undefined
    return res.data?.live
  }

  /**
   * 取兑换码
   * @param version 场次给的 `code_ver`
   * @param actId 活动 id
   * @returns 兑换码；取不到时 undefined
   */
  async #codes(version: string, actId: string): Promise<LiveCode[] | undefined> {
    const url = `${CODE_URL}?version=${encodeURIComponent(version)}&time=${Math.floor(this.#now() / 1000)}`
    const res = await this.#call<{ code_list?: { title?: string; code?: string }[] }>(url, actId)
    if (res?.retcode !== 0) return undefined
    return (res.data?.code_list ?? []).map(one => ({
      // 官方标题里带 `<span>` 一类标记，原样印会把标签当文字显示出来
      items: (one.title ?? "").replace(/<.*?>/g, "").trim(),
      code: (one.code ?? "").trim()
    }))
  }

  /**
   * 查一个游戏当期前瞻直播的兑换码
   * @param game 游戏
   * @returns 结果
   */
  async codes(game: GameKey): Promise<LiveCodeResult> {
    const hit = this.#cache.get(game)
    if (hit && this.#now() - hit.at < TTL_MS) return hit.value

    const value = await this.#fetch(game)
    // 失败也缓存：这几条接口在没有前瞻直播的日子里恒返回"找不到活动"，那是常态而非故障
    this.#cache.set(game, { value, at: this.#now() })
    return value
  }

  /**
   * 真正去取一次
   * @param game 游戏
   * @returns 结果
   */
  async #fetch(game: GameKey): Promise<LiveCodeResult> {
    let actId = await this.#postActId(game)
    let live = actId ? await this.#live(actId) : undefined
    if (!live) {
      const backup = await this.#navActId(game)
      if (backup && backup !== actId) {
        actId = backup
        live = await this.#live(actId)
      }
    }
    if (!actId) return { ok: false, message: "眼下没有正在进行的前瞻直播活动" }
    if ((live?.remain ?? 0) > 0) return { ok: false, message: `${live?.title || "本场直播"}尚未开播，暂无兑换码` }
    if (!live?.code_ver) return { ok: false, message: "眼下没有可用的前瞻直播场次，请在前瞻期间重试" }

    const codes = await this.#codes(live.code_ver, actId)
    if (!codes || codes.length === 0) return { ok: false, message: "这场直播还没有放出兑换码" }

    return {
      ok: true,
      // 标题里那四个字对每一场都一样，去掉之后剩下的才是"哪个版本"
      title: (live.title ?? "").replace("特别直播", "").trim() || "前瞻直播",
      codes,
      startAt: this.#startAt(live)
    }
  }

  /**
   * 算"还没开播"时要印的开播时刻
   *
   * `start` 是东八区的挂钟时间且不带时区，直接 `new Date()` 会按运行机器的时区解析，
   * 部署在别的时区上会把"已开播"判成"还没开播"，故显式补上 `GMT+0800`。
   * @param live 场次
   * @returns 开播时刻；已开播或已结束时空串
   */
  #startAt(live: LiveRaw): string {
    if (live.is_end || !live.start) return ""
    const start = new Date(`${live.start} GMT+0800`).getTime()
    if (!Number.isFinite(start)) return ""
    return this.#now() < start ? live.start : ""
  }
}
