import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FAVORITE_MODELS_KEY,
  favoritesFirst,
  toggleFavoriteModel,
  useFavoriteModels,
} from '../../src/features/session/favoriteModels.ts'

afterEach(() => {
  localStorage.clear()
  const { result } = renderHook(() => useFavoriteModels())
  for (const m of [...result.current]) act(() => toggleFavoriteModel(m))
})

describe('favorite models', () => {
  it('lists starred models first among the allowed ones, keeping the rest in order', () => {
    expect(favoritesFirst(['default', 'opus', 'sonnet', 'haiku'], ['haiku', 'opus'])).toEqual([
      'opus',
      'haiku',
      'default',
      'sonnet',
    ])
  })
  it('ignores a favorite that is no longer offered, and never adds it', () => {
    expect(favoritesFirst(['opus', 'sonnet'], ['gone', 'sonnet'])).toEqual(['sonnet', 'opus'])
  })
  it('stars by exact value: an alias and its full ID are different entries', () => {
    expect(favoritesFirst(['opus', 'claude-sonnet-5-5', 'sonnet'], ['sonnet'])).toEqual([
      'sonnet',
      'opus',
      'claude-sonnet-5-5',
    ])
  })
  it('is saved on this device and toggles off again', () => {
    const { result } = renderHook(() => useFavoriteModels())
    act(() => toggleFavoriteModel('opus'))
    expect(result.current).toEqual(['opus'])
    expect(JSON.parse(localStorage.getItem(FAVORITE_MODELS_KEY) ?? '[]')).toEqual(['opus'])
    act(() => toggleFavoriteModel('opus'))
    expect(result.current).toEqual([])
  })
})
