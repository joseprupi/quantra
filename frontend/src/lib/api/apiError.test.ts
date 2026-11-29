import { describe, expect, it } from 'vitest';
import { ApiError, describeApiError, unwrapResult } from './apiError';

describe('describeApiError', () => {
  it('rewords a name conflict for any operation', () => {
    const d = describeApiError(
      new ApiError({ code: 'name_conflict', error: 'Cannot restore curve_set: another live row already uses name "GBP set".', request_id: 'r1' }, 409),
      'curve set',
    );
    expect(d.message).toBe('A curve set named “GBP set” already exists. Choose another name.');
    expect(d.field).toBe('name');
    expect(d.requestId).toBe('r1');
  });

  it('lists validation details by field', () => {
    const d = describeApiError(
      new ApiError({ code: 'validation_error', error: 'Request validation failed.', details: [{ loc: ['body', 'canonical_id'], msg: 'Field required' }] }, 422),
    );
    expect(d.message).toBe('Some values were not accepted:');
    expect(d.details).toEqual(['canonical_id: Field required']);
    expect(d.field).toBe('canonical_id');
  });

  it('keeps the envelope when unwrapping a failed result', () => {
    expect(() =>
      unwrapResult({ ok: false, envelope: { code: 'x', error: 'boom', request_id: 'q', details: [{ msg: 'm' }] }, httpStatus: 400, duration_ms: 1 }),
    ).toThrow(ApiError);
    try {
      unwrapResult({ ok: false, envelope: { code: 'x', error: 'boom', request_id: 'q' }, httpStatus: 400, duration_ms: 1 });
    } catch (e) {
      expect((e as ApiError).requestId).toBe('q');
      expect((e as ApiError).httpStatus).toBe(400);
    }
  });

  it('describes plain errors', () => {
    expect(describeApiError(new Error('nope')).message).toBe('nope');
  });
});
