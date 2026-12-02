export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) { super(message); }
}
export const bad = (message: string, code = 'validation_error', extra?: Record<string, unknown>) => new HttpError(400, code, message, extra);
export const unauthorized = (message = 'Oturumunuz geçersiz veya süresi dolmuş. Lütfen yeniden giriş yapın.', code = 'unauthorized') => new HttpError(401, code, message);
export const forbidden = (message = 'Bu kayda erişim yetkiniz yok.') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Kayıt bulunamadı.') => new HttpError(404, 'not_found', message);
export const conflict = (message: string, code = 'conflict', extra?: Record<string, unknown>) => new HttpError(409, code, message, extra);
