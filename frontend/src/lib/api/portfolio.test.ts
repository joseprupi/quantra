import { describe, expect, it } from 'vitest';
import { buildBookTree, descendantIds, flattenBookTree, type BookResponse } from './portfolio';

const book = (id: string, name: string, parent: string | null, positions = 0): BookResponse => ({
  id,
  name,
  parent_book_id: parent,
  currency: 'EUR',
  created_at: '2026-11-20T00:00:00Z',
  updated_at: '2026-11-20T00:00:00Z',
  position_count: positions,
});

describe('buildBookTree', () => {
  it('nests a flat listing by parent, sorted by name, with totals', () => {
    const tree = buildBookTree({
      items: [book('c', 'Example · EUR', 'a', 7), book('a', 'Example · Rates desk', null, 1), book('d', 'Commodities', null, 3), book('e', 'Sub EUR', 'c', 2)],
    });
    expect(tree.map(n => n.book.name)).toEqual(['Commodities', 'Example · Rates desk']);
    const desk = tree[1];
    expect(desk.children.map(n => n.book.name)).toEqual(['Example · EUR']);
    expect(desk.positions).toBe(1);
    expect(desk.totalPositions).toBe(10);
    expect(desk.children[0].children[0].depth).toBe(2);
  });

  it('reads a nested listing (children) the same way', () => {
    const nested = { ...book('a', 'Desk', null, 1), children: [{ ...book('b', 'Book', null, 4), children: [] }] };
    const tree = buildBookTree([nested]);
    expect(tree).toHaveLength(1);
    expect(tree[0].children[0].book.parent_book_id).toBe('a');
    expect(tree[0].totalPositions).toBe(5);
  });

  it('shows a book whose parent is missing as a root and survives a cycle', () => {
    const tree = buildBookTree([book('x', 'Orphan', 'gone'), book('p', 'P', 'q'), book('q', 'Q', 'p')]);
    expect(flattenBookTree(tree).map(n => n.book.name)).toContain('Orphan');
  });

  it('descendantIds holds the book and every book below it', () => {
    const tree = buildBookTree([book('a', 'A', null), book('b', 'B', 'a'), book('c', 'C', 'b'), book('d', 'D', null)]);
    expect([...descendantIds(tree, 'a')].sort()).toEqual(['a', 'b', 'c']);
    expect([...descendantIds(tree, 'd')]).toEqual(['d']);
  });
});
