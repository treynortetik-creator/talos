// A note that starts with a byte-order mark still has frontmatter (#2017 R1-3): the title, the body split and the reflex date all see it,
// the way the kit's Python readers do. Every name here is made up.
import { describe, expect, test } from 'bun:test'
import { noteDate } from '../src/memory/reflex.ts'
import { splitFrontmatter, titleOf } from '../src/memory/text.ts'

const BOM = '﻿'

describe('frontmatter after a byte-order mark', () => {
  test('splitFrontmatter finds the block and the body', () => {
    const r = splitFrontmatter(`${BOM}---\ntitle: Fenna Orchard\nstatus: living\n---\nBody line\n`)
    expect(r.front).toBe('title: Fenna Orchard\nstatus: living')
    expect(r.body).toBe('Body line\n')
  })
  test('CRLF line ends and spaces after the fence still work with a BOM', () => {
    const r = splitFrontmatter(`${BOM}---  \r\ntitle: Fenna Orchard\r\n---\t\r\nBody\r\n`)
    expect(r.front).toBe('title: Fenna Orchard')
    expect(r.body).toBe('Body\r\n')
  })
  test('without a fence the whole text is the body, BOM and all', () => {
    expect(splitFrontmatter(`${BOM}just text`)).toEqual({ front: '', body: `${BOM}just text` })
  })
  test('titleOf reads a title after a BOM', () => {
    expect(titleOf(`${BOM}---\ntitle: Fenna Orchard\n---\n# Other\n`, 'fenna.md')).toBe('Fenna Orchard')
  })
  test('noteDate reads updated, else created, after a BOM (the hook does)', () => {
    expect(noteDate(`${BOM}---\ntitle: A\nupdated: 2026-11-03\ncreated: 2026-01-02\n---\nbody`)).toBe(
      'updated 2026-11-03',
    )
    expect(noteDate(`${BOM}---\r\ntitle: A\r\ncreated: 2026-01-02\r\n---\r\nbody`)).toBe('created 2026-01-02')
    expect(noteDate(`${BOM}no fence\nupdated: 2026-11-03`)).toBe('undated')
  })
})
