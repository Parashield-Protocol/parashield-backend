import { Request, Response } from 'express';
import { RequestTimeoutMiddleware } from './request-timeout.middleware';

// #1061 — the timeout must not touch a response whose headers were already sent.
describe('RequestTimeoutMiddleware race handling', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const makeRes = (headersSent: boolean) => {
    const res: any = {
      headersSent,
      write: jest.fn(() => true),
      end: jest.fn(),
      on: jest.fn(),
      once: jest.fn(),
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    return res;
  };
  const req = { method: 'GET', url: '/x', originalUrl: '/x', headers: {}, socket: { destroy: jest.fn() } } as unknown as Request;

  it('does not send a 408 once headers were already sent', () => {
    const res = makeRes(true);
    new RequestTimeoutMiddleware(1000).use(req, res as Response, jest.fn());
    jest.advanceTimersByTime(1500);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('sends a 408 when the handler is still running at the deadline', () => {
    const res = makeRes(false);
    new RequestTimeoutMiddleware(1000).use(req, res as Response, jest.fn());
    jest.advanceTimersByTime(1500);
    expect(res.status).toHaveBeenCalledWith(408);
  });
});
