import mongoose, { Schema, Document } from 'mongoose';

export type LPOVerificationSource = 'summary' | 'dar' | 'tanga';

/** One printed truck row. `doNo` is the label shown on the paper, not always a real DO. */
export interface ILPOSnapshotRow {
  doNo: string;
  truckNo: string;
  liters: number;
  amount: number;
  isCancelled: boolean;
}

export interface ILPOSnapshot {
  lpoNo: string;
  date: string;
  station: string;
  currency: 'USD' | 'TZS';
  rows: ILPOSnapshotRow[];
}

/**
 * One record per distinct printed version of an LPO. The random `code` goes in the
 * QR; the snapshot is what the paper said, so later amendments can be detected.
 */
export interface ILPOVerification extends Document {
  code: string;
  source: LPOVerificationSource;
  sourceId: mongoose.Types.ObjectId;
  fingerprint: string;
  snapshot: ILPOSnapshot;
  issuedBy?: string;
  createdAt: Date;
}

const rowSchema = new Schema<ILPOSnapshotRow>(
  {
    doNo: { type: String, default: '' },
    truckNo: { type: String, required: true },
    liters: { type: Number, required: true },
    amount: { type: Number, required: true },
    isCancelled: { type: Boolean, default: false },
  },
  { _id: false }
);

const lpoVerificationSchema = new Schema<ILPOVerification>(
  {
    code: { type: String, required: true, unique: true },
    source: { type: String, enum: ['summary', 'dar', 'tanga'], required: true },
    sourceId: { type: Schema.Types.ObjectId, required: true },
    fingerprint: { type: String, required: true },
    snapshot: {
      lpoNo: { type: String, required: true },
      date: { type: String, required: true },
      station: { type: String, default: '' },
      currency: { type: String, enum: ['USD', 'TZS'], required: true },
      rows: { type: [rowSchema], default: [] },
    },
    issuedBy: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'lpoverifications' }
);

// Re-exporting an unchanged LPO reuses its code.
lpoVerificationSchema.index({ source: 1, sourceId: 1, fingerprint: 1 }, { unique: true });

export const LPOVerification = mongoose.model<ILPOVerification>(
  'LPOVerification',
  lpoVerificationSchema
);
