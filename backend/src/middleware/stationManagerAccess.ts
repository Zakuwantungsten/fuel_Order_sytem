import { NextFunction, Response } from 'express';
import { AuthRequest } from './auth';

const isStationManager = (req: AuthRequest): boolean =>
  req.user?.role === 'manager' || req.user?.role === 'station_manager';

const refuse = (res: Response): void => {
  res.status(403).json({ success: false, message: 'You do not have permission to do this.' });
};

/** Station managers have no access at all to the routes that follow. */
export const blockStationManagers = (req: AuthRequest, res: Response, next: NextFunction): void => {
  if (isStationManager(req)) refuse(res);
  else next();
};

/**
 * Station managers may view but not change anything on the routes that follow,
 * whatever the individual route's `authorize` list says.
 */
export const stationManagersReadOnly = (req: AuthRequest, res: Response, next: NextFunction): void => {
  if (isStationManager(req) && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) refuse(res);
  else next();
};
