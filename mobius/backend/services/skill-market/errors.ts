/** 技能市场错误: 统一带 HTTP 状态与稳定错误码, 便于前端展示与排查. */
export class MarketError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.name = 'MarketError';
    this.status = status;
    this.code = code;
  }
}

export function isMarketError(error: unknown): error is MarketError {
  return error instanceof MarketError;
}

export function errorPayload(error: unknown) {
  if (isMarketError(error)) {
    return { error: { code: error.code, message: error.message }, status: error.status };
  }
  const message = (error as any)?.message || '技能市场请求失败';
  return { error: { code: 'market_error', message }, status: 502 };
}
