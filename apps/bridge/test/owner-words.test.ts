// gate-reads: apps/bridge/src/*
import { expect, test } from 'bun:test'
import { appsLogin } from '../src/owner-words.ts'

test('the sign-in command is one the shell takes as written, whatever the server is called', () => {
  expect(appsLogin("Sam's; rm x")).toContain("talos-app apps login 'Sam'\\''s; rm x' ")
})
