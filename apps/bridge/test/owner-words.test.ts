// gate-reads: apps/bridge/src/*
// The owner's computer in every sentence that names it (owner-words.ts, Pantheon's no-Mac-words pass): the Mac's sentences are
// unchanged (the rest of the suite pins them, with the tests' computer pinned to the Mac in preload.ts); no Linux or Windows
// sentence says "Mac"; a Windows sentence never gives a command to run; and the sentences really follow the computer.
import { afterEach, expect, test } from 'bun:test'
import { appsLogin } from '../src/owner-words.ts'
import { OWNER_HOST_TEST } from '../src/platform.ts'

afterEach(() => {
  OWNER_HOST_TEST.host = 'mac' // as preload.ts left it
})

test('the sign-in command is one the shell takes as written, whatever the server is called', () => {
  expect(appsLogin('notion')).toContain('talos-app apps login notion ')
  expect(appsLogin('claude.ai Notion')).toContain("talos-app apps login 'claude.ai Notion' ")
  expect(appsLogin("Sam's; rm x")).toContain("talos-app apps login 'Sam'\\''s; rm x' ")
})
