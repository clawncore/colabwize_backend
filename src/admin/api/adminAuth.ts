import { createHash, randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import { sendCompanionPush } from '../services/companionNotifications';
import express, { Router } from 'express';
import bcrypt from 'bcrypt';
import { prisma } from '../../lib/prisma';
import { AdminAuthService } from '../services/adminAuthService';
import { companionRequired } from '../middleware/companion';
import { resolveAdminRole, resolveSupabaseUser } from '../middleware/platformAdmin';
import { createAuditLog, extractAuditContext } from '../services/auditLogService';
import { adminAuthRateLimiter, adminOperationRateLimiter } from '../../middleware/rateLimiter';
import logger from '../../monitoring/logger';

const router: Router = express.Router();

const challengeHash = (email: string, token: string) => createHash("sha256").update(email).update(":").update(token).digest("hex");

// Helper to track failed attempts and raise SecurityEvent if threshold crossed
async function recordFailedAttempt(email: string, ipAddress?: string, userAgent?: string) {
  try {
    const windowStart = new Date(Date.now() - 15 * 60 * 1000);
    const recentFailures = await (prisma as any).auditLog.count({
      where: {
        action: 'ADMIN_LOGIN_FAILED',
        adminEmail: email.toLowerCase().trim(),
        createdAt: { gte: windowStart },
      },
    });

    if (recentFailures === 3 && companionRequired(email)) {
      void sendCompanionPush('cw_critical', 'Multiple failed admin sign-in attempts').catch(() => logger.warn('Companion security notification failed'));
    }
    if (recentFailures >= 3) {
      await (prisma as any).securityEvent.create({
        data: {
          type: 'brute_force_attempt',
          severity: 'critical',
          description: `Multiple failed admin login attempts (${recentFailures}) detected for ${email}`,
          ipAddress,
          userAgent,
          metadata: { email, count: recentFailures },
        },
      });
    }
  } catch (err: any) {
    logger.error('Failed to record security event:', err);
  }
}

// ==========================================
// 1. ADMIN LOGIN (Step 1 - Password Check)
// ==========================================
router.post('/login', adminAuthRateLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const auditCtx = extractAuditContext(req);
    const normalizedEmail = email.trim().toLowerCase();
    if (companionRequired(normalizedEmail)) {
      const failures = await prisma.auditLog.count({
        where: {
          action: "ADMIN_LOGIN_FAILED",
          adminEmail: normalizedEmail,
          ipAddress: auditCtx.ipAddress ?? null,
          createdAt: { gte: new Date(Date.now() - 15 * 60_000) },
        },
      });
      if (failures >= 3) {
        return res.status(429).json({ success: false, error: "Too many login attempts. Try again later." });
      }
    }
    const validated = await AdminAuthService.validateCredentials(email, password);

    if (!validated) {
      await createAuditLog({
        action: 'ADMIN_LOGIN_FAILED',
        adminEmail: normalizedEmail,
        metadata: { reason: 'Invalid credentials' },
        ...auditCtx,
      });
      await recordFailedAttempt(email, auditCtx.ipAddress, auditCtx.userAgent);
      return res.status(401).json({ success: false, error: 'Invalid admin credentials' });
    }

    const { adminUser, requiresMfa } = validated;

    if (companionRequired(adminUser.email)) {
      if (!/^[a-f0-9]{64}$/i.test(process.env.ADMIN_COMPANION_SECRET || "")) {
        return res.status(503).json({ success: false, error: "Phone approval is unavailable" });
      }
      const pollToken = randomBytes(32).toString("hex");
      const challenge = await prisma.adminLoginChallenge.create({ data: {
        sessionToken: challengeHash(adminUser.email.toLowerCase(), pollToken),
        ipAddress: auditCtx.ipAddress?.slice(0, 45),
        userAgent: auditCtx.userAgent?.slice(0, 512),
        expiresAt: new Date(Date.now() + 120_000),
      } });
      void sendCompanionPush("cw_critical", "Admin sign-in approval requested", {
        challenge_id: challenge.id,
      }).catch(() => logger.warn("Companion sign-in notification failed"));
      return res.set("Cache-Control", "no-store").status(202).json({
        success: true, requiresCompanion: true, challengeId: challenge.id,
        pollToken, expiresAt: challenge.expiresAt,
      });
    }

    if (requiresMfa) {
      return res.json({
        success: true,
        requiresMfa: true,
        email: adminUser.email,
        message: 'MFA verification required. Please enter your 6-digit TOTP code.',
      });
    }

    // Direct login if MFA disabled (explicit opt-out on the admin record)
    const result = await AdminAuthService.verifyMfaAndLogin(
      adminUser.email,
      undefined,
      auditCtx.ipAddress,
      auditCtx.userAgent,
    );
    if (!result) {
      return res.status(400).json({ success: false, error: 'Failed to issue admin session' });
    }

    await createAuditLog({
      action: 'ADMIN_LOGIN_SUCCESS',
      adminEmail: adminUser.email,
      ...auditCtx,
    });

    res.json({
      success: true,
      requiresMfa: false,
      token: result.token,
      admin: result.admin,
    });
  } catch (err: any) {
    logger.error('Admin login error:', err);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ==========================================
// 2. VERIFY MFA (Step 2 - TOTP Code)
// ==========================================
router.post('/companion-status', adminOperationRateLimiter, async (req, res, next) => {
  const { challengeId, pollToken } = req.body ?? {};
  const email = process.env.ADMIN_COMPANION_EMAIL?.trim().toLowerCase();
  if (!email || !companionRequired(email) || typeof challengeId !== "string" ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(challengeId) ||
      typeof pollToken !== "string" || !/^[a-f0-9]{64}$/.test(pollToken)) {
    return res.status(400).json({ success: false, error: "Invalid approval request" });
  }
  res.set("Cache-Control", "no-store");
  try {
    const sessionToken = challengeHash(email, pollToken);
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const challenge = await tx.adminLoginChallenge.findUnique({ where: { sessionToken } });
      if (!challenge || challenge.id !== challengeId) return { status: "UNAVAILABLE" };
      if (challenge.expiresAt <= new Date()) return { status: "EXPIRED" };
      if (challenge.status !== "APPROVED") return { status: challenge.status };
      const { count } = await tx.adminLoginChallenge.updateMany({
        where: { id: challenge.id, status: "APPROVED", expiresAt: { gt: new Date() } },
        data: { status: "CONSUMED" },
      });
      if (!count) return { status: "UNAVAILABLE" };
      const admin = await tx.adminUser.update({
        where: { email },
        data: { last_login: new Date() },
        select: { id: true, email: true, role: true, full_name: true, mfa_enabled: true },
      });
      const token = AdminAuthService.generateToken({
        adminId: admin.id, email: admin.email, role: admin.role, type: "admin", mfaVerified: true, companionVerified: true,
      });
      await tx.auditLog.create({ data: {
        action: "ADMIN_LOGIN_SUCCESS",
        adminEmail: admin.email,
        adminId: admin.id,
        ipAddress: challenge.ipAddress,
        userAgent: challenge.userAgent,
      } });
      return { status: "APPROVED", token, admin, sessionExpiresAt: Date.now() + 2 * 60 * 60_000 - 1000 };
    });
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

router.post('/verify-mfa', adminAuthRateLimiter, async (req, res) => {
  try {
    const { email, mfaCode } = req.body;
    if (typeof email !== 'string' || typeof mfaCode !== 'string' || !email || !mfaCode) {
      return res.status(400).json({ success: false, error: 'Email and MFA code are required' });
    }

    const auditCtx = extractAuditContext(req);
    if (companionRequired(email)) return res.status(403).json({ success: false, error: 'Phone approval required' });
    const result = await AdminAuthService.verifyMfaAndLogin(email, mfaCode, auditCtx.ipAddress, auditCtx.userAgent);

    if (!result) {
      await createAuditLog({
        action: 'ADMIN_MFA_FAILED',
        adminEmail: email,
        metadata: { reason: 'Invalid TOTP code' },
        ...auditCtx,
      });
      await recordFailedAttempt(email, auditCtx.ipAddress, auditCtx.userAgent);
      return res.status(401).json({ success: false, error: 'Invalid MFA verification code' });
    }

    await createAuditLog({
      action: 'ADMIN_MFA_SUCCESS',
      adminEmail: email,
      ...auditCtx,
    });

    // Send login alert notification email (Fire and forget)
    logger.info(`[ADMIN LOGIN ALERT] Admin ${email} authenticated successfully from IP: ${auditCtx.ipAddress || 'unknown'}`);

    res.json({
      success: true,
      token: result.token,
      admin: result.admin,
    });
  } catch (err: any) {
    logger.error('Admin MFA verify error:', err);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ==========================================
// 3. GET CURRENT ADMIN PROFILE
// ==========================================
router.get('/me', async (req, res) => {
  try {
    // Accepts either a dedicated Admin JWT or a Supabase token whose email
    // matches an `admin_users` row (both resolved by resolveAdminRole).
    const role = await resolveAdminRole(req);
    if (!role) {
      const user = await resolveSupabaseUser(req);
      if (typeof user?.email === "string" && companionRequired(user.email)) {
        const admin = await prisma.adminUser.findUnique({ where: { email: user.email.toLowerCase() } });
        if (admin) return res.set("Cache-Control", "no-store").json({ success: true, requiresCompanion: true });
      }
      return res.status(403).json({ success: false, error: 'Not an administrator' });
    }

    const resolved = (req as any).adminUser;
    let admin = null;
    try {
      admin = await prisma.adminUser.findUnique({
        where: { email: resolved.email },
        select: {
          id: true,
          email: true,
          full_name: true,
          role: true,
          permissions: true,
          mfa_enabled: true,
          last_login: true,
          created_at: true,
        },
      });
    } catch (err) {
      logger.warn(
        `AdminUser profile lookup failed (using resolved identity): ${err instanceof Error ? err.message : err}`,
      );
    }

    if (!admin) {
      // The role was already resolved (either from an `admin_users` row or the
      // @colabwize.com domain fallback), so echo back the resolved identity.
      return res.json({
        success: true,
        admin: {
          id: resolved.userId || null,
          email: resolved.email,
          full_name: resolved.email.split("@")[0] || null,
          role: resolved.role,
          permissions: resolved.permissions || [],
          mfa_enabled: false,
          last_login: null,
          created_at: null,
        },
      });
    }

    res.json({ success: true, admin });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// ==========================================
// 4. SETUP INITIAL SUPER ADMIN (SEEDING)
// ==========================================
router.post('/setup-initial', async (req, res) => {
  try {
    const { email, password, fullName, secretKey } = req.body;

    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    if (password.length < 12) {
      return res.status(400).json({ success: false, error: 'Password must be at least 12 characters' });
    }

    // No hardcoded fallback: refuse to run unless explicitly configured.
    const setupKey = process.env.ADMIN_SETUP_KEY;
    if (!setupKey) {
      return res.status(503).json({
        success: false,
        error: 'Admin bootstrap is not configured. Set ADMIN_SETUP_KEY.',
      });
    }
    if (secretKey !== setupKey) {
      return res.status(403).json({ success: false, error: 'Invalid setup secret key' });
    }

    const existingCount = await prisma.adminUser.count();
    if (existingCount > 0) {
      return res.status(400).json({ success: false, error: 'Initial admin setup already completed' });
    }

    const password_hash = await bcrypt.hash(password, 12);
    const mfa_secret = AdminAuthService.generateTotpSecret();
    const backup_codes = AdminAuthService.generateBackupCodes();
    const superAdmin = await prisma.adminUser.create({
      data: {
        email: email.toLowerCase().trim(),
        password_hash,
        full_name: fullName || 'Super Admin',
        role: 'super_admin',
        permissions: ['*'],
        mfa_enabled: true,
        mfa_secret,
        backup_codes,
      },
    });

    await createAuditLog({
      action: 'ADMIN_SETUP_INITIAL',
      adminEmail: superAdmin.email,
      metadata: { adminId: superAdmin.id },
      ...extractAuditContext(req),
    });

    res.json({
      success: true,
      message: 'Super Admin successfully created',
      admin: {
        id: superAdmin.id,
        email: superAdmin.email,
        role: superAdmin.role,
      },
      // Returned exactly once so the operator can enroll their authenticator.
      mfa: {
        secret: mfa_secret,
        backupCodes: backup_codes,
      },
    });
  } catch (err: any) {
    logger.error('Initial admin setup error:', err);
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

export default router;
