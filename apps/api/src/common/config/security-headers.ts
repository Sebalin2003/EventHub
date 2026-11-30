import type { NextFunction, Request, Response } from 'express';

/**
 * Cabeceras de seguridad de la API. nginx las agrega a la web, pero en la nube (Railway/Render)
 * la API se expone directamente y respondía sin ninguna. La API solo devuelve JSON:
 * no carga scripts ni se muestra dentro de frames.
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // HSTS solo tiene efecto bajo HTTPS; en local por HTTP el navegador lo ignora.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}
