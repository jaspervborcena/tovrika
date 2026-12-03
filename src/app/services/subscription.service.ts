import { Injectable, inject } from '@angular/core';
import { Firestore, collection, addDoc, updateDoc, doc, getDocs, query, where, Timestamp } from '@angular/fire/firestore';
import { getDoc as fbGetDoc } from 'firebase/firestore';
import { OfflineDocumentService } from '../core/services/offline-document.service';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { AuthService } from './auth.service';
import { app } from '../firebase.config';
import { Subscription as SubDoc, SubscriptionFeatures } from '../interfaces/subscription.interface';

@Injectable({ providedIn: 'root' })
export class SubscriptionService {
  private readonly firestore = inject(Firestore);
  private readonly auth = inject(AuthService);
  private readonly offlineDocService = inject(OfflineDocumentService);

  private readonly collectionName = 'subscriptions';

  private getMostRecentSubscriptionDocument(documents: any[]): any | null {
    if (!documents.length) return null;
    const getRecency = (raw: any): number =>
      new Date(raw?.updatedAt?.toDate?.() ?? raw?.updatedAt ?? raw?.createdAt?.toDate?.() ?? raw?.createdAt ?? raw?.startDate?.toDate?.() ?? raw?.startDate ?? raw?.endDate?.toDate?.() ?? raw?.endDate ?? 0).getTime() || 0;
    return [...documents].sort((left, right) => getRecency(right.data()) - getRecency(left.data()))[0];
  }

  // Default features (can be refined per plan later)
  getDefaultFeatures(): SubscriptionFeatures {
    return {
      maxStores: 1,
      maxDevicesPerStore: 2,
      maxProducts: 1000,
      maxUsers: 5,
      transactionLimit: 10000,
      cloudSync: true,
      birCompliance: true,
      crmEnabled: false,
      loyaltyEnabled: false,
      apiAccess: false,
      whiteLabel: false,
    };
  }

  /** Create a new subscription with sane defaults */
  async createSubscription(input: Omit<SubDoc, 'id' | 'createdAt' | 'updatedAt' | 'features'> & { features?: Partial<SubscriptionFeatures> }): Promise<string> {
    const user = this.auth.getCurrentUser();
    if (!user?.uid) throw new Error('Not authenticated');

    const now = Timestamp.now();

    const features: SubscriptionFeatures = { ...this.getDefaultFeatures(), ...(input.features || {}) };

    const payload: any = {
      ...input,
      uid: input.uid || user.uid,
      features,
      startDate: input.startDate instanceof Date ? Timestamp.fromDate(input.startDate) : input.startDate,
      endDate: input.endDate instanceof Date ? Timestamp.fromDate(input.endDate) : input.endDate,
      trialStart: input.trialStart ? (input.trialStart instanceof Date ? Timestamp.fromDate(input.trialStart) : input.trialStart) : null,
      createdAt: now,
      updatedAt: now,
    };

    const colRef = collection(this.firestore, this.collectionName);
    
    try {
      const docRef = await addDoc(colRef, payload);
      return docRef.id;
    } catch (error) {
      console.warn('⚠️ Failed to create subscription online, trying offline mode:', error);
      
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isNetworkError = errorMessage.includes('timeout') || 
                            errorMessage.includes('network') || 
                            errorMessage.includes('connection') ||
                            !navigator.onLine;
      
      if (isNetworkError) {
        console.log('📱 Creating subscription in offline mode...');
        try {
          const offlineId = await this.offlineDocService.createDocument(this.collectionName, payload);
          return offlineId;
        } catch (offlineError) {
          console.error('❌ Failed to create subscription both online and offline:', offlineError);
          throw new Error('Failed to create subscription. Please check your connection and try again.');
        }
      } else {
        throw error;
      }
    }
  }

  /** Helper: Create a 14-day trial subscription */
  async createTrial(companyId: string, storeId: string, uid: string, days = 14): Promise<string> {
    const now = new Date();
    const end = new Date(now);
    end.setDate(end.getDate() + days);
    return this.createSubscription({
      subscriptionId: crypto.randomUUID(),
      companyId,
      storeId,
      uid,
      planType: 'freemium',
      status: 'trial',
      startDate: now,
      endDate: end,
      isTrial: true,
      trialStart: now,
      trialDays: days,
      paymentMethod: 'gcash',
      amountPaid: 0,
      currency: 'PHP',
      features: this.getDefaultFeatures()
    } as any);
  }

  /** Helper: Create a paid subscription starting at a given date for duration in months */
  async createPaid(companyId: string, storeId: string, uid: string, planType: 'basic' | 'standard' | 'premium', startDate: Date, durationMonths: number, amountPaid: number, extras?: Partial<SubDoc>): Promise<string> {
    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + durationMonths);
    return this.createSubscription({
      subscriptionId: crypto.randomUUID(),
      companyId,
      storeId,
      uid,
      planType,
      status: 'active',
      startDate,
      endDate,
      isTrial: false,
      paymentMethod: 'gcash',
      amountPaid,
      currency: 'PHP',
      ...extras
    } as any);
  }

  /** Immediately activate a subscription paid via PayPal and sync the store's subscriptionEndDate */
  async createPaidPayPal(
    companyId: string,
    storeId: string,
    uid: string,
    planType: 'basic' | 'standard' | 'premium',
    durationMonths: number,
    amountPaid: number,
    paypalTxId: string,
    payerName: string,
    payerEmail: string
  ): Promise<string> {
    const startDate = new Date();
    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + durationMonths);

    // 1. Create active subscription doc
    const subId = await this.createSubscription({
      subscriptionId: crypto.randomUUID(),
      companyId,
      storeId,
      uid,
      planType,
      status: 'active',
      startDate,
      endDate,
      isTrial: false,
      paymentMethod: 'credit_card',
      paymentReference: paypalTxId,
      amountPaid,
      currency: 'PHP',
      features: this.getDefaultFeatures()
    } as any);

    // 2. Sync subscriptionEndDate on the store doc so access checks pick it up immediately
    try {
      const storeRef = doc(this.firestore, 'stores', storeId);
      await updateDoc(storeRef, {
        subscriptionEndDate: Timestamp.fromDate(endDate),
        updatedAt: Timestamp.now()
      });
    } catch (e) {
      // Non-fatal: subscription doc is the source of truth; store field is a convenience cache
      console.warn('⚠️ Could not sync subscriptionEndDate on store doc:', e);
    }

    return subId;
  }

  /** Update an existing subscription by document id */
  async updateSubscription(docId: string, updates: Partial<SubDoc>): Promise<void> {
    const now = Timestamp.now();
    const updatesPayload: any = { ...updates, updatedAt: now };
    if (updates.startDate instanceof Date) updatesPayload.startDate = Timestamp.fromDate(updates.startDate);
    if (updates.endDate instanceof Date) updatesPayload.endDate = Timestamp.fromDate(updates.endDate);
    if ((updates as any).trialStart instanceof Date) updatesPayload.trialStart = Timestamp.fromDate((updates as any).trialStart);

    await this.offlineDocService.updateDocument(this.collectionName, docId, updatesPayload);
  }

  /** Get the latest subscription for a company+store */
  async getSubscriptionForStore(companyId: string, storeId: string): Promise<{ id: string; data: SubDoc } | null> {
    const colRef = collection(this.firestore, this.collectionName);
    const qRef = query(colRef, where('companyId', '==', companyId), where('storeId', '==', storeId));
    const snap = await getDocs(qRef);
    if (snap.empty) return null;
    const d = this.getMostRecentSubscriptionDocument(snap.docs)!;
    const raw = d.data() as any;
    const toDate = (v: any) => v?.toDate?.() || v || null;
    const sub: SubDoc = {
      id: d.id,
      subscriptionId: raw.subscriptionId,
      companyId: raw.companyId,
      storeId: raw.storeId,
      uid: raw.uid,
      planType: raw.planType,
      status: raw.status,
      startDate: toDate(raw.startDate),
      endDate: toDate(raw.endDate),
      trialStart: toDate(raw.trialStart),
      trialDays: raw.trialDays,
      isTrial: raw.isTrial,
      promoCode: raw.promoCode ?? null,
      referralCode: raw.referralCode ?? null,
      paymentMethod: raw.paymentMethod,
      paymentReference: raw.paymentReference,
      amountPaid: raw.amountPaid,
      currency: raw.currency,
      paymentReceiptUrl: raw.paymentReceiptUrl,
      features: raw.features as SubscriptionFeatures,
      createdAt: toDate(raw.createdAt),
      updatedAt: toDate(raw.updatedAt),
    };
    return { id: d.id, data: sub };
  }

  /** Get the latest subscription for a company (fallback when store-specific subscription not found) */
  async getLatestSubscriptionForCompany(companyId: string): Promise<{ id: string; data: SubDoc } | null> {
    const colRef = collection(this.firestore, this.collectionName);
    const qRef = query(colRef, where('companyId', '==', companyId));
    const snap = await getDocs(qRef);
    if (snap.empty) return null;
    const d = this.getMostRecentSubscriptionDocument(snap.docs)!;
    const raw = d.data() as any;
    const toDate = (v: any) => v?.toDate?.() || v || null;
    const sub: SubDoc = {
      id: d.id,
      subscriptionId: raw.subscriptionId,
      companyId: raw.companyId,
      storeId: raw.storeId,
      uid: raw.uid,
      planType: raw.planType,
      status: raw.status,
      startDate: toDate(raw.startDate),
      endDate: toDate(raw.endDate),
      trialStart: toDate(raw.trialStart),
      trialDays: raw.trialDays,
      isTrial: raw.isTrial,
      promoCode: raw.promoCode ?? null,
      referralCode: raw.referralCode ?? null,
      paymentMethod: raw.paymentMethod,
      paymentReference: raw.paymentReference,
      amountPaid: raw.amountPaid,
      currency: raw.currency,
      paymentReceiptUrl: raw.paymentReceiptUrl,
      features: raw.features as SubscriptionFeatures,
      createdAt: toDate(raw.createdAt),
      updatedAt: toDate(raw.updatedAt),
    };
    return { id: d.id, data: sub };
  }

  /** Upload a payment receipt screenshot to Firebase Storage and return the URL */
  async uploadPaymentReceipt(file: File, params: { companyId: string; storeId: string; subscriptionId: string; paymentMethod: 'gcash' | 'paymaya' | string }): Promise<string> {
    const storage = getStorage(app); // Use environment-configured Firebase app
    const user = this.auth.getCurrentUser();
    if (!user?.uid) throw new Error('Not authenticated');
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const path = `${params.storeId}/payments/${params.subscriptionId}/${params.paymentMethod}_${ts}.${ext}`;
    const r = ref(storage, path);
    const snap = await uploadBytes(r, file, { contentType: file.type || 'image/jpeg' });
    const url = await getDownloadURL(snap.ref);
    return url;
  }

  /** Get a subscription document directly by its document ID */
  async getSubscriptionById(docId: string): Promise<{ id: string; data: SubDoc } | null> {
    const dRef = doc(this.firestore, this.collectionName, docId);
    const snap = await fbGetDoc(dRef);
    if (!snap.exists()) return null;
    const raw = snap.data() as any;
    const toDate = (v: any) => v?.toDate?.() || v || null;
    const sub: SubDoc = {
      id: snap.id,
      subscriptionId: raw.subscriptionId,
      companyId: raw.companyId,
      storeId: raw.storeId,
      uid: raw.uid,
      planType: raw.planType,
      status: raw.status,
      startDate: toDate(raw.startDate),
      endDate: toDate(raw.endDate),
      trialStart: toDate(raw.trialStart),
      trialDays: raw.trialDays,
      isTrial: raw.isTrial,
      promoCode: raw.promoCode ?? null,
      referralCode: raw.referralCode ?? null,
      paymentMethod: raw.paymentMethod,
      paymentReference: raw.paymentReference,
      amountPaid: raw.amountPaid,
      currency: raw.currency,
      paymentReceiptUrl: raw.paymentReceiptUrl,
      features: raw.features as SubscriptionFeatures,
      createdAt: toDate(raw.createdAt),
      updatedAt: toDate(raw.updatedAt),
    };
    return { id: snap.id, data: sub };
  }
}
