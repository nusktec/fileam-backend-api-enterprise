export interface FinancialDocumentUploadInput {
  documentType: string;
  description?: string;
  documentDate: Date;
  amount: number;
  currency: string;
  fileUrl?: string;
  vendor?: string;
  vendorTin?: string;
  invoiceNumber?: string;
  vatAmount?: number;
  subTotalExclVat?: number;
  /** Optional: link this upload to an existing structured invoice (same company). */
  invoiceId?: string;
}
