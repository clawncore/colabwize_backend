import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import logger from "../monitoring/logger";

// General API Rate Limiter
// 100 requests per minute
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests, please try again later."
  },
  handler: (req, res, next, options) => {
    logger.warn(`Rate limit exceeded: ${req.ip} -> ${req.originalUrl}`);
    res.status(options.statusCode).send(options.message);
  }
});

// Stricter Auth Rate Limiter
// 10 requests per minute to prevent brute force
export const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts, please try again later."
  },
  handler: (req, res, next, options) => {
    logger.warn(`Auth Rate limit exceeded: ${req.ip}`);
    res.status(options.statusCode).send(options.message);
  }
});

// AI/Upload Heavy Operation Limiter
// 20 requests per minute for resource intensive operations
export const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Upload/AI limit reached, please slow down."
  },
  handler: (req, res, next, options) => {
    logger.warn(`Upload Rate limit exceeded: ${req.ip} -> ${req.originalUrl}`);
    res.status(options.statusCode).send(options.message);
  }
});

// Admin Auth Rate Limiter — alias of authLimiter for admin login routes
export const adminAuthRateLimiter = authLimiter;

// Admin Operation Limiter (Internal)
export const adminOperationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
});

// Per-user rate limiter for provider API calls (Zotero/Mendeley).
// 30 requests per minute per authenticated user — prevents abuse of
// third-party provider APIs and protects against unexpected throttling.
export const providerApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => {
    // Key by authenticated user ID, falling back to normalised IP for unauthenticated.
    // ipKeyGenerator handles IPv6 address normalisation to prevent bypass.
    return req.user?.id || ipKeyGenerator(req);
  },
  message: {
    success: false,
    message: "Too many provider API requests. Please try again in a minute.",
  },
  handler: (req, res, next, options) => {
    logger.warn(`Provider API rate limit exceeded: user=${(req as any).user?.id || "anon"} ip=${req.ip} -> ${req.originalUrl}`);
    res.status(options.statusCode).send(options.message);
  },
});

// Review-link code checks. The pass itself also locks after repeated failures.
export const reviewAccessLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many access attempts. Wait a minute and try again.",
  },
  handler: (req, res, next, options) => {
    logger.warn(`Review access rate limit exceeded: ${req.ip}`);
    res.status(options.statusCode).send(options.message);
  },
});

// Stricter limiter for review write operations (create round, add pass, revoke).
// Prevents a user from flooding the system with review invitations.
export const reviewWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => {
    return (req as any).user?.id || ipKeyGenerator(req);
  },
  message: {
    success: false,
    message: "Too many review actions. Slow down and try again later.",
  },
  handler: (req, res, next, options) => {
    logger.warn(`Review write rate limit exceeded: user=${(req as any).user?.id || "anon"} ip=${req.ip} -> ${req.originalUrl}`);
    res.status(options.statusCode).send(options.message);
  },
});

// Stricter limiter for review submission (annotations submit).
export const reviewSubmitLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => {
    return (req as any).user?.id || ipKeyGenerator(req);
  },
  message: {
    success: false,
    message: "Too many review submissions. Slow down and try again later.",
  },
  handler: (req, res, next, options) => {
    logger.warn(`Review submit rate limit exceeded: user=${(req as any).user?.id || "anon"} ip=${req.ip} -> ${req.originalUrl}`);
    res.status(options.statusCode).send(options.message);
  },
});

