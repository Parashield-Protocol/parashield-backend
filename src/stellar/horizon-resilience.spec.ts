import {
  HorizonCircuitBreaker,
  HorizonTimeoutError,
  HorizonUnavailableError,
  isRetryableHorizonError,
  isTimeoutError,
} from './horizon-resilience';

describe('isRetryableHorizonError', () => {
  it('classifies 429 as retryable', () => {
    expect(isRetryableHorizonError({ response: { status: 429 } })).toBe(true);
    expect(isRetryableHorizonError({ status: 429 })).toBe(true);
  });

  it('classifies 5xx as retryable except 501 and 505', () => {
    expect(isRetryableHorizonError({ response: { status: 500 } })).toBe(true);
    expect(isRetryableHorizonError({ response: { status: 502 } })).toBe(true);
    expect(isRetryableHorizonError({ response: { status: 503 } })).toBe(true);
    expect(isRetryableHorizonError({ response: { status: 504 } })).toBe(true);
    expect(isRetryableHorizonError({ response: { status: 501 } })).toBe(false);
    expect(isRetryableHorizonError({ response: { status: 505 } })).toBe(false);
  });

  it('classifies timeouts as retryable', () => {
    expect(isRetryableHorizonError(new HorizonTimeoutError('fetch', 3, 1000))).toBe(true);
    expect(isRetryableHorizonError({ code: 'ETIMEDOUT' })).toBe(true);
    expect(isRetryableHorizonError({ code: 'ECONNABORTED' })).toBe(true);
    expect(isRetryableHorizonError({ code: 'ESOCKETTIMEDOUT' })).toBe(true);
    expect(isRetryableHorizonError(new Error('request timed out'))).toBe(true);
  });

  it('classifies network errors as retryable', () => {
    expect(isRetryableHorizonError({ code: 'ECONNRESET' })).toBe(true);
    expect(isRetryableHorizonError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isRetryableHorizonError({ code: 'EAI_AGAIN' })).toBe(true);
    expect(isRetryableHorizonError({ code: 'EPIPE' })).toBe(true);
  });

  it('classifies non-retryable errors (404, 400) as not retryable', () => {
    expect(isRetryableHorizonError({ response: { status: 404 } })).toBe(false);
    expect(isRetryableHorizonError({ response: { status: 400 } })).toBe(false);
    expect(isRetryableHorizonError({ status: 404 })).toBe(false);
    expect(isRetryableHorizonError({ status: 400 })).toBe(false);
    expect(isRetryableHorizonError(new Error('bad request'))).toBe(false);
    expect(isRetryableHorizonError({ code: 'UNKNOWN_CODE' })).toBe(false);
  });
});

describe('isTimeoutError', () => {
  it('detects HorizonTimeoutError and timeout codes/messages', () => {
    expect(isTimeoutError(new HorizonTimeoutError('op', 1, 100))).toBe(true);
    expect(isTimeoutError({ code: 'ETIMEDOUT' })).toBe(true);
    expect(isTimeoutError(new Error('connect timeout'))).toBe(true);
  });

  it('does not flag non-timeout errors', () => {
    expect(isTimeoutError(new Error('not found'))).toBe(false);
    expect(isTimeoutError({ code: 'ECONNRESET' })).toBe(false);
  });
});

describe('HorizonCircuitBreaker', () => {
  let breaker: HorizonCircuitBreaker;

  beforeEach(() => {
    breaker = new HorizonCircuitBreaker(3, 30_000);
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('opens after threshold consecutive timeouts', () => {
    expect(breaker.isOpen).toBe(false);

    breaker.recordTimeout();
    breaker.recordTimeout();
    expect(breaker.isOpen).toBe(false);

    breaker.recordTimeout();
    expect(breaker.isOpen).toBe(true);
  });

  it('fails fast while the circuit is open', () => {
    for (let i = 0; i < 3; i++) breaker.recordTimeout();

    expect(() => breaker.acquire('fetchAccount')).toThrow(HorizonUnavailableError);
  });

  it('transitions to half-open after resetTimeoutMs and allows a probe', () => {
    for (let i = 0; i < 3; i++) breaker.recordTimeout();

    jest.advanceTimersByTime(30_000);

    // Half-open: first acquire is let through as the probe
    expect(() => breaker.acquire('probe')).not.toThrow();
    // Second acquire while probe is in flight is rejected
    expect(() => breaker.acquire('other')).toThrow(HorizonUnavailableError);
  });

  it('probe success closes the circuit', () => {
    for (let i = 0; i < 3; i++) breaker.recordTimeout();
    jest.advanceTimersByTime(30_000);

    breaker.acquire('probe');
    breaker.recordResponse();

    expect(breaker.isOpen).toBe(false);
    expect(() => breaker.acquire('next')).not.toThrow();
  });

  it('probe timeout reopens the circuit', () => {
    for (let i = 0; i < 3; i++) breaker.recordTimeout();
    jest.advanceTimersByTime(30_000);

    breaker.acquire('probe');
    breaker.recordTimeout();

    expect(breaker.isOpen).toBe(true);
    expect(() => breaker.acquire('next')).toThrow(HorizonUnavailableError);
  });

  it('recordResponse resets the consecutive timeout counter', () => {
    breaker.recordTimeout();
    breaker.recordTimeout();
    breaker.recordResponse();

    breaker.recordTimeout();
    breaker.recordTimeout();
    expect(breaker.isOpen).toBe(false);

    breaker.recordTimeout();
    expect(breaker.isOpen).toBe(true);
  });

  it('single timeout does not open the circuit', () => {
    breaker.recordTimeout();
    expect(breaker.isOpen).toBe(false);
    expect(() => breaker.acquire('op')).not.toThrow();
  });
});
