import { NextFunction, Request, Response } from 'express';
import { User } from '../models/User';
import { normalizeTruckNo } from '../utils/truckNumber';
import logger from '../utils/logger';

/**
 * Everything a driver login may call. Anything not listed is refused, so a new
 * endpoint is closed to drivers until it is deliberately added here.
 *
 * A captured group is a truck number that must be the driver's own. The list
 * endpoints without one already filter to the driver's truck themselves.
 */
const DRIVER_ROUTES: { methods?: string[]; path: RegExp }[] = [
  { path: /^\/(?:auth|mfa|notifications)(?:\/|$)/ },
  { methods: ['GET'], path: /^\/announcements(?:\/|$)/ },
  { methods: ['GET'], path: /^\/config\/(?:branding|stations)$/ },
  { methods: ['GET'], path: /^\/fuel-records$/ },
  { methods: ['GET'], path: /^\/lpo-documents\/entries(?:\/filters)?$/ },
  { methods: ['GET'], path: /^\/lpo-documents\/driver-entries\/([^/]+)$/ },
  { methods: ['GET'], path: /^\/delivery-orders\/truck\/([^/]+)(?:\/current-journey)?$/ },
];

/** Matches the driver's own truck however its spacing or hyphens were stored. */
export async function ownTruckPattern(user: { userId: string; username: string }): Promise<RegExp> {
  const account = user.userId.startsWith('driver_')
    ? null
    : await User.findById(user.userId).select('truckNo').lean();
  const truck = normalizeTruckNo(account?.truckNo || user.username).replace(/[^A-Z0-9]/g, '');
  return new RegExp(`^${truck.split('').join('[\\s-]*')}$`, 'i');
}

async function ownsTruck(user: { userId: string; username: string }, truck: string): Promise<boolean> {
  const wanted = normalizeTruckNo(truck);
  if (!wanted) return false;
  if (wanted === normalizeTruckNo(user.username)) return true;
  if (user.userId.startsWith('driver_')) return false;
  // Driver accounts in the users collection may have a username that is not the truck.
  const account = await User.findById(user.userId).select('truckNo').lean();
  return !!account?.truckNo && wanted === normalizeTruckNo(account.truckNo);
}

export async function isDriverRequestAllowed(
  user: { userId: string; username: string },
  method: string,
  originalUrl: string
): Promise<boolean> {
  const path = originalUrl.split('?')[0].replace(/^\/api(?:\/v\d+)?(?=\/)/, '').replace(/(.)\/+$/, '$1');
  for (const route of DRIVER_ROUTES) {
    if (route.methods && !route.methods.includes(method)) continue;
    const match = route.path.exec(path);
    if (!match) continue;
    if (match[1] === undefined) return true;
    try {
      return await ownsTruck(user, decodeURIComponent(match[1]));
    } catch {
      return false; // malformed encoding
    }
  }
  return false;
}

/** Called by `authenticate` once `req.user` is set. */
export async function continueAsDriver(
  req: Request & { user?: { userId: string; username: string } },
  res: Response,
  next: NextFunction
): Promise<void> {
  if (await isDriverRequestAllowed(req.user!, req.method, req.originalUrl)) {
    next();
    return;
  }
  logger.warn(`Driver ${req.user!.username} refused ${req.method} ${req.originalUrl.split('?')[0]}`);
  res.status(403).json({ success: false, message: 'You do not have permission to view this.' });
}
