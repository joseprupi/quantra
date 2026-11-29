import { describe, expect, it } from 'vitest';
import { businessIdProblem, idFromName } from './ids';

describe('business ids', () => {
  it('accepts index-like ids and rejects unsafe ones', () => {
    expect(businessIdProblem('EURIBOR_6M')).toBeNull();
    expect(businessIdProblem('eur.corp-1')).toBeNull();
    expect(businessIdProblem('')).toMatch(/required/);
    expect(businessIdProblem('QA CC/one?x=1')).toMatch(/only letters/);
    expect(businessIdProblem('1abc')).toMatch(/start with a letter/);
    expect(businessIdProblem('é')).toMatch(/start with a letter/);
  });
  it('derives an id from a name', () => {
    expect(idFromName('EUR corp / senior')).toBe('EUR_corp_senior');
    expect(idFromName('  ')).toBe('item');
  });
});
