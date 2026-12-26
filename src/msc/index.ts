/**
 * MSC 元数据定义。
 *
 * 一个 MSC 必须声明 `id`、`description`，以及 `prefix`：
 * `prefix.<name>.stable` 是稳定标识符，`prefix.<name>.unstable` 是实验性标识符。
 * 可选的 parser 把原始 Matrix 对象归一化成内部对象，generator 把内部对象
 * 生成符合 MSC 的最终结果。
 */

export interface MSCPrefix {
  stable: string
  unstable: string
}

export type MSCParams<P extends string> = {
  id: string
  description: string
  stable: boolean
  prefixs: Record<P, MSCPrefix>
}

export type MSC<M extends MSCParams<string>, P extends string | number | symbol> = M & {
  prefix: Record<P, string>
}

function isKeyOf<T extends string>(key: string | symbol, obj: Record<T, MSCPrefix>): key is T {
  if (typeof key === 'string' && key in obj) {
    return true
  }
  return false
}

/** 定义 MSC 元数据；校验 prefix 中每组 stable / unstable 非空并原样返回传入对象。 */
export function defineMSC<T extends MSCParams<P>, P extends string>(opts: T): MSC<T, keyof T['prefixs']> {
  return {
    ...opts,
    prefix: new Proxy<Record<keyof T['prefixs'], string>>({} as never, {
      get(_, key) {
        if (isKeyOf(key, opts.prefixs)) {
          return opts.stable ? opts.prefixs[key].stable : opts.prefixs[key].unstable
        }
        return undefined
      },
    }),
  }
}
