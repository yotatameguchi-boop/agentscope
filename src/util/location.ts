import { findNodeAtLocation, parseTree, type Node } from 'jsonc-parser';

/**
 * 表示用のパス（permissions.allow[2]、mcpServers."my server".env）を、JSON の経路に戻す。
 * 伏せ字にしたキー名を含むなど、元に戻せないときは undefined。
 */
export function pointerSegments(pointer: string): Array<string | number> | undefined {
  if (!pointer || pointer.startsWith('(')) return undefined;
  const out: Array<string | number> = [];
  let i = 0;
  while (i < pointer.length) {
    const c = pointer[i]!;
    if (c === '.') {
      i++;
      continue;
    }
    if (c === '[') {
      const end = pointer.indexOf(']', i);
      if (end === -1) return undefined;
      const n = Number(pointer.slice(i + 1, end));
      if (!Number.isInteger(n)) return undefined;
      out.push(n);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      // JSON.stringify で引用されたキー
      let j = i + 1;
      while (j < pointer.length && pointer[j] !== '"') j += pointer[j] === '\\' ? 2 : 1;
      try {
        out.push(JSON.parse(pointer.slice(i, j + 1)) as string);
      } catch {
        return undefined;
      }
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < pointer.length && pointer[j] !== '.' && pointer[j] !== '[') j++;
    out.push(pointer.slice(i, j));
    i = j;
  }
  return out.length ? out : undefined;
}

/**
 * JSON(C) テキスト中で、表示用パスが指す項目の行番号（1 始まり）を返す関数を作る。
 * 同じファイルに複数の検出があっても構文解析は 1 回で済ませる。見つからなければ undefined。
 */
export function lineLocator(text: string): (pointer: string) => number | undefined {
  let tree: Node | undefined;
  try {
    tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
  } catch {
    tree = undefined;
  }
  let newlines: number[] | undefined;
  return (pointer) => {
    const segs = pointerSegments(pointer);
    if (!tree || !segs) return undefined;
    const node = findNodeAtLocation(tree, segs);
    if (!node) return undefined;
    // オブジェクトのプロパティなら、値ではなくキーの位置を指す
    const at = node.parent?.type === 'property' ? node.parent.offset : node.offset;
    newlines ??= [...text.matchAll(/\n/g)].map((m) => m.index!);
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlines[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}
