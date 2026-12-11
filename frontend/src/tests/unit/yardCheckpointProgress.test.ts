import { describe, it, expect } from 'vitest';
import { summarizeCheckpoints, checkpointLiters } from '../../components/YardCheckpointProgress';
import type { FuelRecord } from '../../types';

const rec = (over: Partial<FuelRecord>): FuelRecord => ({ truckNo: 'T 412 DKV', balance: 80, ...over } as FuelRecord);

describe('summarizeCheckpoints', () => {
  it('reports none when no checkpoint has fuel (yard columns ignored)', () => {
    expect(summarizeCheckpoints(rec({ darYard: 550 } as Partial<FuelRecord>))).toEqual({ going: 0, return: 0, tone: 'none' });
  });

  it('counts going-only progress', () => {
    expect(summarizeCheckpoints(rec({ mbeyaGoing: 450, tdmGoing: 120, zambiaGoing: 380 }))).toEqual({ going: 3, return: 0, tone: 'going' });
  });

  it('marks any return fuel as returning and treats negative values as fuel', () => {
    const s = summarizeCheckpoints(rec({ mbeyaGoing: -450, congoFuel: 200, zambiaReturn: -400, tundumaReturn: 100 }));
    expect(s).toEqual({ going: 2, return: 2, tone: 'returning' });
  });

  it('checkpointLiters returns magnitude and 0 for missing records', () => {
    expect(checkpointLiters(rec({ mbeyaReturn: -250 }), 'mbeyaReturn')).toBe(250);
    expect(checkpointLiters(null, 'mbeyaReturn')).toBe(0);
  });
});
