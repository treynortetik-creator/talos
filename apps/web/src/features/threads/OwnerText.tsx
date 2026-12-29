import type { ReactNode } from 'react'
import { TASK_DONE, TASK_OPEN } from '../../lib/markdown.ts'
import { hasFence, listItem } from '../composer/listItem.ts'
import { ThreadMentionText } from './ThreadMentionText.tsx'

// Only the marker at the start of a line has meaning here. The words stay literal, including paths and math.
export function OwnerText({ text, threadId }: { text: string; threadId: string }) {
  const words = (s: string) => (s.includes('@') ? <ThreadMentionText text={s} threadId={threadId} /> : s)
  const plain = <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{words(text)}</p>
  if (hasFence(text)) return plain

  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let from = 0
  const literal = (to: number) => {
    if (from >= to) return
    const part = lines.slice(from, to).join('\n')
    blocks.push(
      <div key={from}>
        {words(part)}
        {(!part || part.endsWith('\n')) && <br />}
      </div>,
    )
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const heading = /^(#{1,4}) (?=\S)/.exec(line)
    if (heading) {
      literal(i)
      const Heading = `h${heading[1].length}` as 'h1' | 'h2' | 'h3' | 'h4'
      blocks.push(<Heading key={i}>{words(line.slice(heading[0].length))}</Heading>)
      from = i + 1
      continue
    }
    let item = listItem(line)
    if (!item?.words.trim()) continue
    literal(i)
    const Tag = item.number ? 'ol' : 'ul'
    const items: ReactNode[] = []
    let digits = 1
    from = i
    while (item?.words.trim() && Boolean(item.number) === (Tag === 'ol')) {
      const box = item.check && (item.check === ' ' ? TASK_OPEN : TASK_DONE)
      const task = box === TASK_DONE ? 'md-task md-task-done' : box ? 'md-task md-task-open' : undefined
      if (item.number) digits = Math.max(digits, String(item.number).length)
      const indent = Math.min(item.indent.length, 12)
      items.push(
        <li
          key={from}
          className={task}
          value={item.number}
          style={{ marginInlineStart: `calc(${indent}ch - ${box ? 1.25 : 0}em)` }}
        >
          {box && `${box} `}
          {words(item.words)}
        </li>,
      )
      item = listItem(lines[++from] ?? '')
    }
    blocks.push(
      <Tag key={i} style={digits > 2 ? { paddingInlineStart: `${digits + 2}ch` } : undefined}>
        {items}
      </Tag>,
    )
    i = from - 1
  }
  if (!blocks.length) return plain
  literal(lines.length)
  return <div className="prose-talos owner-text whitespace-pre-wrap">{blocks}</div>
}
