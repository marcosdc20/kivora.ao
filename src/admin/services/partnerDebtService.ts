/**
 * partnerDebtService.ts — Kivora Site Admin & Partner Portal
 * Gestão de quotas de licenças a crédito (slots rotativos), carteira pré-paga (wallet),
 * limites de segurança e tabela de preços de atacado (Firestore)
 */

import {
  collection, doc, setDoc, updateDoc,
  onSnapshot, getDocs, getDoc,
  Timestamp,
} from 'firebase/firestore';
import { db } from '../../lib/firebase';
import type { PlanType } from '../types';
import { promoteProvisionalLicenseToDefinitive } from './licenseService';
import { cleanFirestoreData } from '../../lib/firestoreUtils';

export interface PartnerPricingPlan {
  plan_type: PlanType;
  label: string;
  cost_aoa: number;
}

export interface PartnerDebtEntry {
  id: string;
  partner_id: string;
  partner_name: string;
  license_id: string;
  company_name: string;
  plan_type: PlanType;
  cost_aoa: number;
  client_price_aoa: number;
  created_at: number;
  paid: boolean;
  paid_at: number | null;
  payment_method?: 'wallet' | 'credit' | 'provisional';
  is_provisional?: boolean;
  provisional_target_plan?: PlanType;
}

export interface PartnerAccount {
  id: string;
  code: string;
  name: string;
  email: string;
  phone: string;
  region: string;
  credit_slots_limit: number;      // Número máximo de licenças a crédito ativas em aberto (ex: 2 a 15)
  credit_limit_aoa?: number;       // Legado / Referência financeira
  wallet_balance_aoa: number;      // Saldo da carteira pré-paga
  tier: 'bronze' | 'silver' | 'gold' | 'diamond';
  status: 'active' | 'pending' | 'suspended';
  overdue_days_limit?: number;     // Padrão 15 dias
  credit_issuance_mode?: 'manual_approval' | 'auto_instant'; // Modo de emissão a crédito
}

export interface PartnerLicensingPolicy {
  tier_slots: {
    bronze: number;
    silver: number;
    gold: number;
    diamond: number;
  };
  // Custo de terminal extra para o Admin / Venda direta (Cliente final)
  admin_extra_seat_cost_aoa: number;

  // Custo base de terminal extra de atacado para parceiro
  partner_extra_seat_base_cost_aoa: number;

  // Custo de terminal extra por Nível do parceiro (Bronze, Silver, Gold, Diamond)
  tier_extra_seat_costs: {
    bronze: number;
    silver: number;
    gold: number;
    diamond: number;
  };

  // Preço sugerido de venda de terminal ao cliente final
  retail_extra_seat_price_aoa: number;

  overdue_tolerance_days: number;
  provisional_lifetime_days: number;
  require_provisional_lifetime: boolean;
  extra_seat_cost_aoa: number; // Mantido para compatibilidade retroativa
  min_wallet_topup_aoa: number;
  partner_membership_fee_aoa: number;
  partner_requirements: string[];
  membership_bank_info: {
    bank: string;
    iban: string;
    account_number?: string;
    beneficiary?: string;
  };
  membership_bank_info_2?: {
    bank: string;
    iban: string;
    account_number?: string;
    beneficiary?: string;
  };
  updated_at?: number;
}

export const DEFAULT_PARTNER_POLICY: PartnerLicensingPolicy = {
  tier_slots: {
    bronze: 2,
    silver: 4,
    gold: 8,
    diamond: 15,
  },
  admin_extra_seat_cost_aoa: 35000,
  partner_extra_seat_base_cost_aoa: 25000,
  tier_extra_seat_costs: {
    bronze: 25000,
    silver: 20000,
    gold: 15000,
    diamond: 10000,
  },
  retail_extra_seat_price_aoa: 35000,
  overdue_tolerance_days: 15,
  provisional_lifetime_days: 30,
  require_provisional_lifetime: true,
  extra_seat_cost_aoa: 25000,
  min_wallet_topup_aoa: 50000,
  partner_membership_fee_aoa: 25000,
  partner_requirements: [
    'Taxa de Adesão & Credenciamento de 25.000 Kz',
    'NIF Comercial ou Declaração de Actividade de TI / Consultoria',
    'Conhecimento básico de informática e sistemas Windows 10/11',
    'Compromisso com o código de ética e suporte de qualidade ao cliente final',
  ],
  membership_bank_info: {
    bank: 'Banco BAI',
    iban: '',
    account_number: '',
    beneficiary: 'VISUAL SOFTWARE / KIVORA TECNOLOGIAS, LDA',
  },
  membership_bank_info_2: {
    bank: 'Banco BFA',
    iban: '',
    account_number: '',
    beneficiary: 'VISUAL SOFTWARE / KIVORA TECNOLOGIAS, LDA',
  },
};

export const TIER_DEFAULT_SLOTS: Record<'bronze' | 'silver' | 'gold' | 'diamond', number> = DEFAULT_PARTNER_POLICY.tier_slots;

/**
 * Retorna o custo unitário do terminal extra para um determinado parceiro consoante o seu nível (tier)
 */
export function getPartnerSeatCost(
  tier: 'bronze' | 'silver' | 'gold' | 'diamond' = 'bronze',
  policy: PartnerLicensingPolicy = DEFAULT_PARTNER_POLICY
): number {
  if (policy.tier_extra_seat_costs && policy.tier_extra_seat_costs[tier] !== undefined) {
    return policy.tier_extra_seat_costs[tier];
  }
  if (policy.partner_extra_seat_base_cost_aoa !== undefined) {
    const discounts: Record<'bronze' | 'silver' | 'gold' | 'diamond', number> = {
      bronze: 0,
      silver: 0.20,
      gold: 0.40,
      diamond: 0.60,
    };
    const discount = discounts[tier] || 0;
    return Math.round(policy.partner_extra_seat_base_cost_aoa * (1 - discount));
  }
  return policy.extra_seat_cost_aoa || 25000;
}

/**
 * Retorna o custo unitário do terminal extra para vendas diretas do Admin / Preço público
 */
export function getAdminSeatCost(policy: PartnerLicensingPolicy = DEFAULT_PARTNER_POLICY): number {
  return policy.admin_extra_seat_cost_aoa || policy.extra_seat_cost_aoa || 35000;
}

export async function savePartnerPolicy(policy: PartnerLicensingPolicy): Promise<void> {
  await setDoc(doc(db, 'settings', 'partner_policy'), cleanFirestoreData({
    ...policy,
    updated_at: Date.now(),
  }), { merge: true });

  // Sincroniza em 2 vias com as configurações globais da empresa
  try {
    const bank1 = policy.membership_bank_info;
    const bank2 = policy.membership_bank_info_2;
    if (bank1 || bank2) {
      await setDoc(doc(db, 'system_settings', 'company_info'), cleanFirestoreData({
        bank1Name: bank1?.bank || '',
        ibanBai: bank1?.iban || '',
        bank1Account: bank1?.account_number || '',
        bank2Name: bank2?.bank || '',
        ibanBfa: bank2?.iban || '',
        bank2Account: bank2?.account_number || '',
        ibanTitular: bank1?.beneficiary || bank2?.beneficiary || 'VISUAL SOFTWARE LIMITADA',
        updatedAt: Date.now(),
      }), { merge: true });
    }
  } catch (err) {
    console.warn('Aviso ao sincronizar partner_policy com system_settings:', err);
  }
}

export async function getPartnerPolicy(): Promise<PartnerLicensingPolicy> {
  try {
    const snap = await getDoc(doc(db, 'settings', 'partner_policy'));
    if (snap.exists()) {
      return { ...DEFAULT_PARTNER_POLICY, ...(snap.data() as any) };
    }
    return DEFAULT_PARTNER_POLICY;
  } catch {
    return DEFAULT_PARTNER_POLICY;
  }
}

export function subscribePartnerPolicy(cb: (policy: PartnerLicensingPolicy) => void): () => void {
  try {
    return onSnapshot(doc(db, 'settings', 'partner_policy'), (snap) => {
      if (snap.exists()) {
        cb({ ...DEFAULT_PARTNER_POLICY, ...(snap.data() as any) });
      } else {
        cb(DEFAULT_PARTNER_POLICY);
      }
    }, () => cb(DEFAULT_PARTNER_POLICY));
  } catch {
    cb(DEFAULT_PARTNER_POLICY);
    return () => {};
  }
}

export const DEFAULT_PARTNER_PRICING: PartnerPricingPlan[] = [
  { plan_type: 'monthly',    label: 'Mensal (30 Dias)',     cost_aoa: 15000  },
  { plan_type: 'quarterly',  label: 'Trimestral (90 Dias)', cost_aoa: 40000  },
  { plan_type: 'semiannual', label: 'Semestral (180 Dias)', cost_aoa: 70000  },
  { plan_type: 'annual',     label: 'Anual (365 Dias)',     cost_aoa: 120000 },
  { plan_type: 'lifetime',   label: 'Vitalício',            cost_aoa: 800000 },
];

export async function savePartnerPricing(plans: PartnerPricingPlan[]): Promise<void> {
  const promises = plans.map((p) =>
    setDoc(doc(db, 'partner_pricing', p.plan_type), cleanFirestoreData({
      plan_type: p.plan_type,
      label: p.label,
      cost_aoa: p.cost_aoa,
      updated_at: Date.now(),
    }), { merge: true })
  );
  await Promise.all(promises);
}

export async function getPartnerPricing(): Promise<PartnerPricingPlan[]> {
  try {
    const snap = await getDocs(collection(db, 'partner_pricing'));
    if (snap.empty) return DEFAULT_PARTNER_PRICING;
    const plans: PartnerPricingPlan[] = [];
    snap.forEach((d) => {
      const data = d.data();
      plans.push({ plan_type: data.plan_type as PlanType, label: data.label || d.id, cost_aoa: Number(data.cost_aoa) || 0 });
    });
    return plans;
  } catch {
    return DEFAULT_PARTNER_PRICING;
  }
}

export function subscribePartnerPricing(cb: (plans: PartnerPricingPlan[]) => void): () => void {
  try {
    return onSnapshot(collection(db, 'partner_pricing'), (snap) => {
      if (snap.empty) { cb(DEFAULT_PARTNER_PRICING); return; }
      const plans: PartnerPricingPlan[] = [];
      snap.forEach((d) => {
        const data = d.data();
        plans.push({ plan_type: data.plan_type as PlanType, label: data.label || d.id, cost_aoa: Number(data.cost_aoa) || 0 });
      });
      const order: PlanType[] = ['daily','weekly','biweekly','monthly','quarterly','semiannual','annual','quadrennial','lifetime'];
      plans.sort((a, b) => order.indexOf(a.plan_type) - order.indexOf(b.plan_type));
      cb(plans);
    }, () => cb(DEFAULT_PARTNER_PRICING));
  } catch {
    cb(DEFAULT_PARTNER_PRICING);
    return () => {};
  }
}

/**
 * Regista uma entrada no extrato de débitos do parceiro garantindo ID único quando necessário
 * (evita colisão de update em expansões de postos ou renovações da mesma licença).
 */
export async function recordPartnerDebt(
  entry: Omit<PartnerDebtEntry, 'id'>,
  options?: { uniqueDocId?: boolean }
): Promise<void> {
  const randomSuffix = `${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const docId = options?.uniqueDocId || !entry.license_id
    ? `DEBT-${randomSuffix}`
    : entry.license_id;
  const payload: Record<string, any> = {
    id: docId,
    partner_id: entry.partner_id || '',
    partner_name: entry.partner_name || '',
    license_id: entry.license_id || docId,
    company_name: entry.company_name || '',
    plan_type: entry.plan_type || 'monthly',
    cost_aoa: entry.cost_aoa || 0,
    client_price_aoa: entry.client_price_aoa || 0,
    paid: entry.paid ?? false,
    paid_at: entry.paid_at ?? null,
    created_at: entry.created_at || Date.now(),
    payment_method: entry.payment_method || 'credit',
    is_provisional: entry.is_provisional ?? false,
    _ts: Timestamp.fromMillis(entry.created_at || Date.now()),
  };

  if (entry.provisional_target_plan) {
    payload.provisional_target_plan = entry.provisional_target_plan;
  }

  await setDoc(doc(db, 'partner_debts', docId), cleanFirestoreData(payload), { merge: true });
}

/**
 * Liquida dívidas e promove automaticamente quaisquer licenças provisórias a definitivas
 */
export async function markDebtsPaid(debtIds: string[]): Promise<void> {
  const promises = debtIds.map(async (id) => {
    const debtRef = doc(db, 'partner_debts', id);
    const snap = await getDoc(debtRef);
    if (snap.exists()) {
      const data = snap.data();
      await updateDoc(debtRef, { paid: true, paid_at: Date.now() });

      // Se a licença associada for provisória ou vitalícia pendente, promove a definitiva
      if (data.license_id) {
        await promoteProvisionalLicenseToDefinitive(
          data.license_id,
          data.provisional_target_plan || data.plan_type
        );
      }
    }
  });
  await Promise.all(promises);
}

/**
 * Retorna a quantidade de slots de crédito atualmente em uso (não pagos e não pagos por wallet)
 */
export function getActiveCreditSlots(debts: PartnerDebtEntry[]): number {
  return debts.filter((d) => !d.paid && d.payment_method !== 'wallet').length;
}

/**
 * Verifica se existem dívidas com mais de `maxDays` dias sem liquidação
 */
export function hasOverdueDebts(debts: PartnerDebtEntry[], maxDays = 15): boolean {
  const now = Date.now();
  const maxMs = maxDays * 86_400_000;
  return debts.some((d) => !d.paid && d.payment_method !== 'wallet' && (now - d.created_at) > maxMs);
}

/**
 * Retorna os dias da dívida mais antiga pendente
 */
export function getOldestUnpaidDebtDays(debts: PartnerDebtEntry[]): number {
  const unpaid = debts.filter((d) => !d.paid && d.payment_method !== 'wallet');
  if (unpaid.length === 0) return 0;
  const oldest = Math.min(...unpaid.map((d) => d.created_at));
  return Math.floor((Date.now() - oldest) / 86_400_000);
}

/**
 * Reconcilia licenças emitidas pelo parceiro que porventura ainda não tenham registo em partner_debts
 */
export async function reconcilePartnerDebtsWithLicenses(
  partnerCode: string,
  partnerName: string,
  licenses: Array<{
    id: string;
    partner_id?: string;
    company_name: string;
    plan_type: PlanType;
    created_at: number;
    extra_seats?: number;
    notes?: string;
    price_aoa?: number;
    is_provisional?: boolean;
  }>,
  existingDebts: PartnerDebtEntry[],
  policy: PartnerLicensingPolicy = DEFAULT_PARTNER_POLICY,
  pricingPlans: PartnerPricingPlan[] = DEFAULT_PARTNER_PRICING,
  tier: 'bronze' | 'silver' | 'gold' | 'diamond' = 'bronze'
): Promise<void> {
  const clean = (partnerCode || '').trim().toLowerCase();
  if (!clean) return;

  const existingLicenseIds = new Set(existingDebts.map((d) => (d.license_id || d.id).toLowerCase()));

  for (const lic of licenses) {
    const licPartnerId = (lic.partner_id || '').trim().toLowerCase();
    const licPartnerCode = ((lic as any).partner_code || '').trim().toLowerCase();
    const licMatches = licPartnerId === clean || licPartnerCode === clean || (lic.notes && lic.notes.toLowerCase().includes(clean));

    if (licMatches && !existingLicenseIds.has(lic.id.toLowerCase())) {
      const baseCost = pricingPlans.find((p) => p.plan_type === lic.plan_type)?.cost_aoa ?? 120000;
      const seatCost = getPartnerSeatCost(tier, policy);
      const totalCost = baseCost + (lic.extra_seats || 0) * seatCost;
      const isPaidViaWallet = Boolean(lic.notes && lic.notes.toLowerCase().includes('carteira pré-paga'));

      await recordPartnerDebt({
        partner_id: partnerCode,
        partner_name: partnerName,
        license_id: lic.id,
        company_name: lic.company_name,
        plan_type: lic.plan_type,
        cost_aoa: totalCost,
        client_price_aoa: lic.price_aoa || Math.round(totalCost * 1.8),
        created_at: lic.created_at || Date.now(),
        paid: isPaidViaWallet,
        paid_at: isPaidViaWallet ? (lic.created_at || Date.now()) : null,
        payment_method: isPaidViaWallet ? 'wallet' : 'credit',
        is_provisional: lic.is_provisional ?? false,
      }).catch((err) => console.warn('Erro ao reconciliar débito de licença:', err));
    }
  }
}

export function subscribePartnerDebts(
  partnerId: string | string[],
  cb: (debts: PartnerDebtEntry[]) => void
): () => void {
  try {
    const rawList = Array.isArray(partnerId) ? partnerId : [partnerId];
    const cleanSet = new Set(
      rawList.filter(Boolean).map((s) => s.trim().toLowerCase())
    );

    if (cleanSet.size === 0) {
      cb([]);
      return () => {};
    }

    return onSnapshot(collection(db, 'partner_debts'), (snap) => {
      const debts: PartnerDebtEntry[] = [];
      snap.forEach((d) => {
        const data = d.data();
        const pId = (data.partner_id || '').trim().toLowerCase();
        const pCode = (data.partner_code || '').trim().toLowerCase();
        const licId = (data.license_id || d.id || '').trim().toLowerCase();

        let matches = false;
        for (const clean of cleanSet) {
          if (!clean) continue;
          if (
            pId === clean ||
            pCode === clean ||
            licId === clean ||
            (clean.length > 3 && pId.length > 3 && pId.includes(clean))
          ) {
            matches = true;
            break;
          }
        }

        if (matches) {
          debts.push({
            id: d.id,
            partner_id: data.partner_id || (rawList[0] || ''),
            partner_name: data.partner_name || '',
            license_id: data.license_id || d.id,
            company_name: data.company_name || '',
            plan_type: data.plan_type as PlanType,
            cost_aoa: Number(data.cost_aoa) || 0,
            client_price_aoa: Number(data.client_price_aoa) || 0,
            created_at: Number(data.created_at) || Date.now(),
            paid: Boolean(data.paid),
            paid_at: data.paid_at ? Number(data.paid_at) : null,
            payment_method: data.payment_method || (data.paid ? 'wallet' : 'credit'),
            is_provisional: Boolean(data.is_provisional),
            provisional_target_plan: data.provisional_target_plan as PlanType | undefined,
          });
        }
      });
      debts.sort((a, b) => b.created_at - a.created_at);
      cb(debts);
    }, (err) => {
      console.warn('Erro ao escutar partner_debts:', err);
      cb([]);
    });
  } catch (e) {
    console.warn(e);
    cb([]);
    return () => {};
  }
}

export function subscribeAllDebts(cb: (debts: PartnerDebtEntry[]) => void): () => void {
  try {
    return onSnapshot(collection(db, 'partner_debts'), (snap) => {
      const debts: PartnerDebtEntry[] = [];
      snap.forEach((d) => {
        const data = d.data();
        debts.push({
          id: d.id,
          partner_id: data.partner_id || '',
          partner_name: data.partner_name || '',
          license_id: data.license_id || d.id,
          company_name: data.company_name || '',
          plan_type: data.plan_type as PlanType,
          cost_aoa: Number(data.cost_aoa) || 0,
          client_price_aoa: Number(data.client_price_aoa) || 0,
          created_at: Number(data.created_at) || Date.now(),
          paid: Boolean(data.paid),
          paid_at: data.paid_at ? Number(data.paid_at) : null,
          payment_method: data.payment_method || (data.paid ? 'wallet' : 'credit'),
          is_provisional: Boolean(data.is_provisional),
          provisional_target_plan: data.provisional_target_plan as PlanType | undefined,
        });
      });
      debts.sort((a, b) => b.created_at - a.created_at);
      cb(debts);
    }, (err) => {
      console.warn('Erro subscribeAllDebts:', err);
      cb([]);
    });
  } catch {
    cb([]);
    return () => {};
  }
}

/**
 * Escuta a conta do parceiro com Quota de Slots de Crédito, Saldo de Carteira e Categoria
 * Suporta múltiplos identificadores (código, ID, aliases e e-mail)
 */
export function subscribePartnerAccount(
  partnerCodeOrIdentifiers: string | string[],
  cb: (account: PartnerAccount | null) => void,
  userEmail?: string
): () => void {
  try {
    const rawList = Array.isArray(partnerCodeOrIdentifiers)
      ? [...partnerCodeOrIdentifiers]
      : [partnerCodeOrIdentifiers];
    if (userEmail) rawList.push(userEmail);

    const cleanList = rawList
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().toLowerCase());
    const emailList = cleanList.filter((s) => s.includes('@'));

    return onSnapshot(collection(db, 'partners'), (snap) => {
      let matchedDoc: any = null;
      let matchedId = cleanList[0] || '';

      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const dId = docSnap.id.trim().toLowerCase();
        const dCode = (d.code || '').trim().toLowerCase();
        const dAlias = (d.alias_code || '').trim().toLowerCase();
        const dEmail = (d.email || '').trim().toLowerCase();
        const dProto = (d.protocol || '').trim().toLowerCase();
        const dSuggested = (d.partner_code_suggested || '').trim().toLowerCase();

        const matchesCode = cleanList.some(
          (c) => c === dId || c === dCode || c === dAlias || c === dProto || c === dSuggested
        );
        const matchesEmail = emailList.length > 0 && dEmail.length > 0 && emailList.includes(dEmail);

        if (matchesCode || matchesEmail) {
          if (
            !matchedDoc ||
            (d.status === 'active' && matchedDoc.status !== 'active') ||
            (d.code && !matchedDoc.code) ||
            (d.credit_limit_aoa && !matchedDoc.credit_limit_aoa)
          ) {
            matchedDoc = d;
            matchedId = docSnap.id;
          }
        }
      });

      if (matchedDoc) {
        const tier = (matchedDoc.tier as any) || 'bronze';
        const defaultSlots = TIER_DEFAULT_SLOTS[tier as keyof typeof TIER_DEFAULT_SLOTS] || 2;

        cb({
          id: matchedId,
          code: matchedDoc.code || matchedId,
          name: matchedDoc.name || matchedDoc.responsible || 'Parceiro Kivora',
          email: matchedDoc.email || '',
          phone: matchedDoc.phone || '',
          region: matchedDoc.region || 'Luanda',
          credit_slots_limit: Number(matchedDoc.credit_slots_limit) || defaultSlots,
          credit_limit_aoa: Number(matchedDoc.credit_limit_aoa) || 250000,
          wallet_balance_aoa: Number(matchedDoc.wallet_balance_aoa) || 0,
          tier,
          status: matchedDoc.status || 'active',
          overdue_days_limit: Number(matchedDoc.overdue_days_limit) || 15,
          credit_issuance_mode: (matchedDoc.credit_issuance_mode as any) || 'auto_instant',
        });
      } else {
        cb(null);
      }
    }, (err) => {
      console.warn('Erro subscribePartnerAccount:', err);
      cb(null);
    });
  } catch (err) {
    console.warn('Erro ao inicializar subscribePartnerAccount:', err);
    cb(null);
    return () => {};
  }
}

/**
 * Resolve a referência real do documento do parceiro em /partners (suporta ID direto, code ou email)
 */
export async function resolvePartnerDocRef(partnerIdentifier: string) {
  const clean = (partnerIdentifier || '').trim();
  if (!clean) return doc(db, 'partners', 'unknown');

  const directRef = doc(db, 'partners', clean);
  const directSnap = await getDoc(directRef).catch(() => null);
  if (directSnap && directSnap.exists()) return directRef;

  const snap = await getDocs(collection(db, 'partners')).catch(() => null);
  if (snap) {
    const cleanLower = clean.toLowerCase();
    for (const d of snap.docs) {
      const data = d.data();
      if (
        d.id.toLowerCase() === cleanLower ||
        (data.code && String(data.code).trim().toLowerCase() === cleanLower) ||
        (data.email && String(data.email).trim().toLowerCase() === cleanLower)
      ) {
        return doc(db, 'partners', d.id);
      }
    }
  }

  return directRef;
}

/**
 * Deduz saldo da carteira do parceiro
 */
export async function deductPartnerWallet(partnerCode: string, amountAoa: number): Promise<boolean> {
  const pRef = await resolvePartnerDocRef(partnerCode);
  const snap = await getDoc(pRef);
  if (!snap.exists()) return false;
  const currentWallet = Number(snap.data().wallet_balance_aoa) || 0;
  if (currentWallet < amountAoa) return false;

  await updateDoc(pRef, {
    wallet_balance_aoa: Math.max(0, currentWallet - amountAoa),
    updatedAt: Date.now(),
  });
  return true;
}

/**
 * Adiciona saldo (recarga de wallet) ao parceiro
 */
export async function topUpPartnerWallet(partnerCode: string, amountAoa: number): Promise<void> {
  const pRef = await resolvePartnerDocRef(partnerCode);
  const snap = await getDoc(pRef);
  const currentWallet = snap.exists() ? (Number(snap.data().wallet_balance_aoa) || 0) : 0;

  await setDoc(pRef, {
    wallet_balance_aoa: currentWallet + amountAoa,
    updatedAt: Date.now(),
  }, { merge: true });
}

/**
 * Atualiza quotas de slots de crédito, carteira e categorias de parceiro
 */
export async function updatePartnerWalletAndCredit(
  partnerCode: string,
  updates: {
    wallet_balance_aoa?: number;
    credit_slots_limit?: number;
    credit_limit_aoa?: number;
    tier?: 'bronze' | 'silver' | 'gold' | 'diamond';
    credit_issuance_mode?: 'manual_approval' | 'auto_instant';
  }
): Promise<void> {
  const pRef = await resolvePartnerDocRef(partnerCode);
  await setDoc(pRef, cleanFirestoreData({
    ...updates,
    updatedAt: Date.now(),
  }), { merge: true });
}
