import { Fragment, memo, useMemo, useState, type ReactNode } from 'react'
import { copyMarkdown } from '../export'

interface MarkdownMessageProps {
  content: string
  highlight?: string
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function HighlightText({
  text,
  highlight,
}: {
  text: string
  highlight?: string
}) {
  const term = highlight?.trim()
  if (!term || !text) return <>{text}</>
  const regex = new RegExp(`(${escapeRegExp(term)})`, 'gi')
  const parts = text.split(regex)
  if (parts.length <= 1) return <>{text}</>
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark key={idx} className="awbSearchMark">
            {part}
          </mark>
        ) : (
          <Fragment key={idx}>{part}</Fragment>
        ),
      )}
    </>
  )
}

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase()
  return trimmed.startsWith('https://') || trimmed.startsWith('http://')
}

function renderHighlightedText(text: string, highlight?: string, keyPrefix = 't'): ReactNode {
  const term = highlight?.trim()
  if (!term) return text
  const regex = new RegExp(`(${escapeRegExp(term)})`, 'gi')
  const parts = text.split(regex)
  if (parts.length <= 1) return text
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <mark key={`${keyPrefix}-m-${i}`} className="awbSearchMark">
        {part}
      </mark>
    ) : (
      <Fragment key={`${keyPrefix}-p-${i}`}>{part}</Fragment>
    ),
  )
}

function renderInline(text: string, highlight?: string, keyBase = 'in'): ReactNode[] {
  const nodes: ReactNode[] = []
  // Order matters: inline code > markdown link > bold > italic > strikethrough > bare http(s) URL
  const pattern =
    /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*]+?)\*\*)|(\*([^*\n]+?)\*)|(~~([^~\n]+?)~~)|(https?:\/\/[^\s<>"'`)\]]+)/g

  let lastIdx = 0
  let match: RegExpExecArray | null
  let tokenIdx = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      const plain = text.slice(lastIdx, match.index)
      nodes.push(
        <Fragment key={`${keyBase}-plain-${tokenIdx++}`}>
          {renderHighlightedText(plain, highlight, `${keyBase}-hp-${tokenIdx}`)}
        </Fragment>,
      )
    }

    const k = `${keyBase}-tok-${tokenIdx++}`
    if (match[1]) {
      const codeText = match[1].slice(1, -1)
      nodes.push(
        <code key={k} className="awbMdInlineCode">
          {renderHighlightedText(codeText, highlight, `${k}-c`)}
        </code>,
      )
    } else if (match[2]) {
      const label = match[3]
      const href = match[4]
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={k}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="awbMdLink"
          >
            {renderHighlightedText(label, highlight, `${k}-a`)}
          </a>,
        )
      } else {
        nodes.push(
          <Fragment key={k}>
            {renderHighlightedText(match[2], highlight, `${k}-u`)}
          </Fragment>,
        )
      }
    } else if (match[5]) {
      nodes.push(
        <strong key={k}>{renderInline(match[6], highlight, `${k}-b`)}</strong>,
      )
    } else if (match[7]) {
      nodes.push(<em key={k}>{renderInline(match[8], highlight, `${k}-i`)}</em>)
    } else if (match[9]) {
      nodes.push(<del key={k}>{renderInline(match[10], highlight, `${k}-s`)}</del>)
    } else if (match[11]) {
      let rawUrl = match[11]
      let trailing = ''
      while (/[.,;:!?。，；：！？]$/.test(rawUrl)) {
        trailing = rawUrl.slice(-1) + trailing
        rawUrl = rawUrl.slice(0, -1)
      }
      nodes.push(
        <Fragment key={k}>
          <a
            href={rawUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="awbMdLink"
          >
            {renderHighlightedText(rawUrl, highlight, `${k}-url`)}
          </a>
          {trailing}
        </Fragment>,
      )
    }

    lastIdx = pattern.lastIndex
  }

  if (lastIdx < text.length) {
    nodes.push(
      <Fragment key={`${keyBase}-tail`}>
        {renderHighlightedText(text.slice(lastIdx), highlight, `${keyBase}-ht`)}
      </Fragment>,
    )
  }

  return nodes
}

// Lightweight zero-dependency syntax tokenizer returning pure React elements
const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'def', 'default', 'del', 'elif', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'fn', 'for', 'from', 'func', 'function', 'if',
  'impl', 'import', 'in', 'interface', 'is', 'lambda', 'let', 'match',
  'new', 'nil', 'none', 'None', 'not', 'null', 'or', 'pass', 'pub',
  'raise', 'return', 'self', 'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT',
  'INNER', 'GROUP', 'ORDER', 'BY', 'LIMIT', 'INSERT', 'INTO', 'UPDATE',
  'DELETE', 'CREATE', 'TABLE', 'INDEX', 'AS', 'AND', 'OR', 'NOT', 'NULL',
  'select', 'where', 'join', 'group', 'order', 'limit', 'insert', 'update',
  'static', 'struct', 'super', 'switch', 'this', 'throw', 'true', 'True',
  'False', 'try', 'type', 'typeof', 'undefined', 'use', 'var', 'void',
  'while', 'with', 'yield',
])

function highlightCodeLine(
  line: string,
  lang: string,
  searchTerm?: string,
  lineKey = 'l',
): ReactNode[] {
  const lowerLang = lang.toLowerCase()
  const isHashComment =
    lowerLang === 'py' ||
    lowerLang === 'python' ||
    lowerLang === 'sh' ||
    lowerLang === 'bash' ||
    lowerLang === 'zsh' ||
    lowerLang === 'shell' ||
    lowerLang === 'yaml' ||
    lowerLang === 'yml' ||
    lowerLang === 'toml'

  // Tokenize strings, comments, numbers, and identifiers safely
  const tokenRe = isHashComment
    ? /(#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g
    : /(\/\/.*$|\/\*[\s\S]*?\*\/|--\s.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g

  const out: ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  let idx = 0

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      out.push(
        <Fragment key={`${lineKey}-p-${idx++}`}>
          {renderHighlightedText(line.slice(last, m.index), searchTerm, `${lineKey}-hp-${idx}`)}
        </Fragment>,
      )
    }

    const tok = m[0]
    const k = `${lineKey}-s-${idx++}`
    if (m[1]) {
      out.push(
        <span key={k} className="awbSynCom">
          {renderHighlightedText(tok, searchTerm, `${k}-h`)}
        </span>,
      )
    } else if (m[2]) {
      out.push(
        <span key={k} className="awbSynStr">
          {renderHighlightedText(tok, searchTerm, `${k}-h`)}
        </span>,
      )
    } else if (m[3]) {
      out.push(
        <span key={k} className="awbSynNum">
          {renderHighlightedText(tok, searchTerm, `${k}-h`)}
        </span>,
      )
    } else if (m[4] && CODE_KEYWORDS.has(tok)) {
      out.push(
        <span key={k} className="awbSynKw">
          {renderHighlightedText(tok, searchTerm, `${k}-h`)}
        </span>,
      )
    } else {
      out.push(
        <Fragment key={k}>
          {renderHighlightedText(tok, searchTerm, `${k}-h`)}
        </Fragment>,
      )
    }
    last = tokenRe.lastIndex
  }

  if (last < line.length) {
    out.push(
      <Fragment key={`${lineKey}-end`}>
        {renderHighlightedText(line.slice(last), searchTerm, `${lineKey}-he`)}
      </Fragment>,
    )
  }

  return out
}

function CodeBlock({
  lang,
  code,
  highlight,
}: {
  lang: string
  code: string
  highlight?: string
}) {
  const [copied, setCopied] = useState(false)
  const lines = useMemo(() => code.split('\n'), [code])
  const displayLang = lang.trim() || 'code'

  async function handleCopy() {
    const ok = await copyMarkdown(code)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }

  return (
    <div className="awbMdCodeBlock">
      <div className="awbMdCodeHead">
        <span className="awbMdCodeLang">{displayLang}</span>
        <button
          type="button"
          className="awbMdCodeCopy"
          onClick={() => void handleCopy()}
        >
          {copied ? '✓ 已复制' : '复制代码'}
        </button>
      </div>
      <pre className="awbMdCodePre">
        <code>
          {lines.map((line, i) => (
            <Fragment key={i}>
              {highlightCodeLine(line, displayLang, highlight, `cl-${i}`)}
              {i < lines.length - 1 ? '\n' : ''}
            </Fragment>
          ))}
        </code>
      </pre>
    </div>
  )
}

type MdBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | {
      type: 'table'
      headers: string[]
      alignments: ('left' | 'center' | 'right')[]
      rows: string[][]
    }
  | { type: 'paragraph'; lines: string[] }

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every(c => /^:?-{3,}:?$/.test(c))
}

function parseTableAlignments(line: string): ('left' | 'center' | 'right')[] {
  return splitTableRow(line).map(c => {
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function parseMarkdownBlocks(raw: string): MdBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)/.exec(trimmed)
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0]
      const fenceLen = fenceMatch[1].length
      const lang = fenceMatch[2] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length) {
        const closeLine = lines[i].trim()
        if (
          closeLine.startsWith(fenceChar.repeat(fenceLen)) &&
          closeLine.replace(new RegExp(`^${fenceChar}+`), '').trim() === ''
        ) {
          i += 1
          break
        }
        codeLines.push(lines[i])
        i += 1
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      })
      i += 1
      continue
    }

    // Markdown table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(line)
      const alignments = parseTableAlignments(lines[i + 1])
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      blocks.push({ type: 'table', headers, alignments, rows })
      continue
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push({ type: 'blockquote', lines: qLines })
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''))
        i += 1
      }
      blocks.push({ type: 'ul', items })
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''))
        i += 1
      }
      blocks.push({ type: 'ol', items })
      continue
    }

    // Paragraph (stop at next block boundary)
    const pLines: string[] = []
    while (i < lines.length) {
      const cur = lines[i]
      const curTrim = cur.trim()
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        /^#{1,4}\s+/.test(curTrim) ||
        /^>\s?/.test(curTrim) ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break
      }
      pLines.push(cur)
      i += 1
    }
    if (pLines.length) {
      blocks.push({ type: 'paragraph', lines: pLines })
    } else {
      i += 1
    }
  }

  return blocks
}

export const MarkdownMessage = memo(function MarkdownMessage({
  content,
  highlight,
}: MarkdownMessageProps) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])

  return (
    <div className="awbMd">
      {blocks.map((block, idx) => {
        const key = `b-${idx}`
        switch (block.type) {
          case 'code':
            return (
              <CodeBlock
                key={key}
                lang={block.lang}
                code={block.code}
                highlight={highlight}
              />
            )
          case 'hr':
            return <hr key={key} className="awbMdHr" />
          case 'heading': {
            const inner = renderInline(block.text, highlight, key)
            if (block.level === 1) return <h3 key={key} className="awbMdH1">{inner}</h3>
            if (block.level === 2) return <h4 key={key} className="awbMdH2">{inner}</h4>
            return <h5 key={key} className="awbMdH3">{inner}</h5>
          }
          case 'blockquote':
            return (
              <blockquote key={key} className="awbMdQuote">
                {block.lines.map((ln, lIdx) => (
                  <p key={`${key}-q-${lIdx}`}>
                    {renderInline(ln, highlight, `${key}-q-${lIdx}`)}
                  </p>
                ))}
              </blockquote>
            )
          case 'ul':
            return (
              <ul key={key} className="awbMdList">
                {block.items.map((item, lIdx) => (
                  <li key={`${key}-li-${lIdx}`}>
                    {renderInline(item, highlight, `${key}-li-${lIdx}`)}
                  </li>
                ))}
              </ul>
            )
          case 'ol':
            return (
              <ol key={key} className="awbMdList is-ordered">
                {block.items.map((item, lIdx) => (
                  <li key={`${key}-oli-${lIdx}`}>
                    {renderInline(item, highlight, `${key}-oli-${lIdx}`)}
                  </li>
                ))}
              </ol>
            )
          case 'table':
            return (
              <div key={key} className="awbMdTableWrap">
                <table className="awbMdTable">
                  <thead>
                    <tr>
                      {block.headers.map((h, cIdx) => (
                        <th
                          key={`${key}-th-${cIdx}`}
                          style={{ textAlign: block.alignments[cIdx] || 'left' }}
                        >
                          {renderInline(h, highlight, `${key}-th-${cIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((r, rIdx) => (
                      <tr key={`${key}-tr-${rIdx}`}>
                        {block.headers.map((_, cIdx) => (
                          <td
                            key={`${key}-td-${rIdx}-${cIdx}`}
                            style={{ textAlign: block.alignments[cIdx] || 'left' }}
                          >
                            {renderInline(r[cIdx] || '', highlight, `${key}-td-${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case 'paragraph':
            return (
              <p key={key} className="awbMdP">
                {block.lines.map((ln, lIdx) => (
                  <Fragment key={`${key}-ln-${lIdx}`}>
                    {renderInline(ln, highlight, `${key}-ln-${lIdx}`)}
                    {lIdx < block.lines.length - 1 && <br />}
                  </Fragment>
                ))}
              </p>
            )
        }
      })}
    </div>
  )
})
