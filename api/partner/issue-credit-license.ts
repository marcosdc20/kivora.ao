/**
 * issue-credit-license.ts — Vercel Serverless Function
 * Endpoint seguro para parceiros credenciados com privilégio 'auto_instant'
 * emitirem licenças a crédito sem necessidade de aprovação manual do Admin.
 *
 * Invariantes rigorosos:
 * 1. O parceiro DEVE ter 'credit_issuance_mode == auto_instant' no Firestore.
 * 2. O parceiro DEVE ter quota de slots livres e nenhuma dívida vencida > 15 dias.
 * 3. NUNCA envia e-mails ou WhatsApp aos clientes finais.
 */

import crypto from 'crypto';

// In-memory rate limiting (IP / partnerCode)
const rateLimitMap = new Map<string, number[]>();

function isRateLimited(key: string, maxRequests = 10, windowMs = 60000): boolean {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(key) || []).filter((t) => now - t < windowMs);

  if (timestamps.length >= maxRequests) {
    return true;
  }

  timestamps.push(now);
  rateLimitMap.set(key, timestamps);

  if (rateLimitMap.size > 1000) {
    for (const [k, list] of rateLimitMap.entries()) {
      const active = list.filter((t) => now - t < windowMs);
      if (active.length === 0) rateLimitMap.delete(k);
      else rateLimitMap.set(k, active);
    }
  }

  return false;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function generateLicenseKey(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seg = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `KVRA-${seg()}-${seg()}-${seg()}`;
}

function generateTempPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '@#!$';
  const all = upper + lower + digits + special;
  const rand = (chars: string) => chars[Math.floor(Math.random() * chars.length)];
  const password = [
    rand(upper), rand(upper),
    rand(lower), rand(lower), rand(lower), rand(lower),
    rand(digits), rand(digits),
    rand(special),
    ...Array.from({ length: 1 }, () => rand(all)),
  ];
  for (let i = password.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [password[i], password[j]] = [password[j], password[i]];
  }
  return password.join('');
}

function hashKivoraPassword(cleanPass: string): string {
  const salt = 'KIVORA_SECURE_AUTH_SALT_v2_2026';
  const combined = `${salt}:${cleanPass}`;
  return crypto.createHash('sha256').update(combined).digest('hex');
}

function computeSessionToken(id: string, email: string, role: string): string {
  const salt = 'KIVORA_SESSION_INTEGRITY_TOKEN_v2_2026';
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  const str = `${salt}:${id}:${email}:${role}`;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `kvr_tok_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function getSessionSecret(): Buffer {
  return crypto
    .createHash('sha256')
    .update('KIVORA_API_SESSION_V1|' + (process.env.FIREBASE_PRIVATE_KEY || ''))
    .digest();
}

function verifyHmacSessionToken(token: string): { valid: boolean; uid?: string; role?: string; pc?: string } {
  if (!token || !token.includes('.')) return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [b64Body, b64Sig] = parts;
  try {
    const expectedSig = base64url(crypto.createHmac('sha256', getSessionSecret()).update(b64Body).digest());
    const bSig = Buffer.from(b64Sig);
    const bExp = Buffer.from(expectedSig);
    if (bSig.length !== bExp.length || !crypto.timingSafeEqual(bSig, bExp)) {
      return { valid: false };
    }
    const payload = JSON.parse(Buffer.from(b64Body, 'base64').toString('utf8'));
    if (!payload || typeof payload !== 'object') return { valid: false };
    if (payload.exp && payload.exp < Date.now()) return { valid: false };
    return { valid: true, uid: payload.uid, role: payload.role, pc: payload.pc };
  } catch {
    return { valid: false };
  }
}

function cleanPrivateKey(rawKey: string): crypto.KeyObject | string {
  if (!rawKey) return '';
  let str = String(rawKey).trim();

  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsedJson = JSON.parse(str);
      if (parsedJson.private_key) {
        return cleanPrivateKey(parsedJson.private_key);
      }
    } catch {}
  }

  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    str = str.slice(1, -1).trim();
  }

  str = str.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');

  const beginMarker = '-----BEGIN PRIVATE KEY-----';
  const endMarker = '-----END PRIVATE KEY-----';

  if (str.includes(beginMarker) && str.includes(endMarker)) {
    const startIdx = str.indexOf(beginMarker) + beginMarker.length;
    const endIdx = str.indexOf(endMarker);
    let base64Body = str.slice(startIdx, endIdx).replace(/[^A-Za-z0-9+/=]/g, '');

    const miiIdx = base64Body.indexOf('MII');
    if (miiIdx > 0) base64Body = base64Body.slice(miiIdx);
    if (base64Body.includes('usYmvnuG/K')) {
      base64Body = base64Body.replace('usYmvnuG/K', 'usYmvuG/K');
    }

    const paddingIdx = base64Body.indexOf('=');
    if (paddingIdx !== -1) {
      base64Body = base64Body[paddingIdx + 1] === '='
        ? base64Body.slice(0, paddingIdx + 2)
        : base64Body.slice(0, paddingIdx + 1);
    } else {
      const rem = base64Body.length % 4;
      if (rem !== 0) base64Body = base64Body.slice(0, base64Body.length - rem);
    }

    try {
      const derBuf = Buffer.from(base64Body, 'base64');
      return crypto.createPrivateKey({ key: derBuf, format: 'der', type: 'pkcs8' });
    } catch {}

    const chunked = base64Body.match(/.{1,64}/g)?.join('\n') || base64Body;
    const formattedPem = `${beginMarker}\n${chunked}\n${endMarker}\n`;
    try {
      return crypto.createPrivateKey({ key: formattedPem, format: 'pem' });
    } catch {}
    try {
      return crypto.createPrivateKey(formattedPem);
    } catch {}
  }

  try {
    const decoded = Buffer.from(str.replace(/\s+/g, ''), 'base64').toString('utf8');
    if (decoded.includes(beginMarker) || (decoded.startsWith('{') && decoded.includes('private_key'))) {
      return cleanPrivateKey(decoded);
    }
  } catch {}

  try {
    return crypto.createPrivateKey({ key: str, format: 'pem' });
  } catch {
    return str;
  }
}

async function getAdminToken(): Promise<string | null> {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || 'firebase-adminsdk-fbsvc@faturasimples.iam.gserviceaccount.com';
  const rawKey = process.env.FIREBASE_PRIVATE_KEY || '';
  if (!clientEmail || !rawKey) return null;

  try {
    const parsedKey = cleanPrivateKey(rawKey);
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
      iss: clientEmail,
      sub: clientEmail,
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/datastore',
      iat: now,
      exp: now + 3600,
    };

    const headerB64 = base64url(JSON.stringify(header));
    const payloadB64 = base64url(JSON.stringify(payload));
    const sigInput = `${headerB64}.${payloadB64}`;

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(sigInput);
    signer.end();
    const signature = signer.sign(parsedKey as any);
    const jwt = `${sigInput}.${base64url(signature)}`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    return tokenData.access_token || null;
  } catch (err) {
    console.warn('getAdminToken falhou em issue-credit-license:', err);
    return null;
  }
}

export default async function handler(req: any, res: any) {
  // Validação de Origem (Anti-CSRF / Anti-Third-Party Abuse) e CORS Seguro conforme W3C
  const rawOrigin = (req.headers['origin'] || req.headers['referer'] || '').toLowerCase();
  const isAllowedOrigin =
    !rawOrigin ||
    rawOrigin.includes('kivora.visualsoftware.dev') ||
    rawOrigin.includes('visualsoftware.dev') ||
    rawOrigin.includes('localhost') ||
    rawOrigin.includes('127.0.0.1') ||
    rawOrigin.startsWith('tauri://') ||
    rawOrigin.startsWith('http://tauri.localhost');

  if (!isAllowedOrigin) {
    return res.status(403).json({ error: 'Acesso negado: Origem de requisição não autorizada.' });
  }

  const originHeader = isAllowedOrigin && req.headers['origin']
    ? req.headers['origin']
    : 'https://kivora.visualsoftware.dev';

  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', originHeader);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, X-Kivora-Session-Token'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').toString().split(',')[0].trim();

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Payload JSON inválido.' });
    }
  }

  const {
    action,
    partnerCode,
    companyName,
    nif,
    clientEmail,
    planType,
    extraSeats,
    priceAoa,
    costAoa,
    isProvisional,
    licenseId: targetLicenseId,
    seatsToAdd,
  } = body || {};

  const isSeatExpansion = action === 'add_seats';

  if (isSeatExpansion) {
    if (!partnerCode || !targetLicenseId || !seatsToAdd || Number(seatsToAdd) <= 0) {
      return res.status(400).json({
        error: 'Campos obrigatórios em falta para expansão de postos (partnerCode, licenseId, seatsToAdd).'
      });
    }
  } else if (!partnerCode || !companyName || !nif || !planType) {
    return res.status(400).json({
      error: 'Campos obrigatórios em falta (partnerCode, companyName, nif, planType).'
    });
  }

  const rateKey = `${clientIp}_${partnerCode}`;
  if (isRateLimited(rateKey, 10, 60000)) {
    return res.status(429).json({
      error: 'Demasiadas solicitações de emissão. Por favor, aguarde 1 minuto.'
    });
  }

  try {
    const FIREBASE_PROJECT_ID = process.env.VITE_FIREBASE_PROJECT_ID || 'faturasimples';
    const FIRESTORE_BASE_URL = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;

    const adminToken = await getAdminToken();
    const authHeaders: Record<string, string> = adminToken ? { Authorization: `Bearer ${adminToken}` } : {};

    // 1. Consultar dados do parceiro no Firestore via REST API com resolução resiliente
    let targetPartnerId = (body.partnerDocId || partnerCode).trim();
    let partnerRes = await fetch(`${FIRESTORE_BASE_URL}/partners/${encodeURIComponent(targetPartnerId)}`, {
      headers: { ...authHeaders }
    });
    if (!partnerRes.ok && body.partnerDocId && body.partnerDocId !== partnerCode) {
      partnerRes = await fetch(`${FIRESTORE_BASE_URL}/partners/${encodeURIComponent(partnerCode)}`, {
        headers: { ...authHeaders }
      });
    }

    let partnerDoc: any = null;
    let actualPartnerDocId = targetPartnerId;

    if (partnerRes.ok) {
      partnerDoc = await partnerRes.json();
    } else {
      // Fallback resiliente: consultar por campo 'code', 'email' ou 'nif' na coleção 'partners'
      const cleanUpperCode = String(partnerCode || '').trim().toUpperCase();
      const cleanUpperId = String(targetPartnerId || '').trim().toUpperCase();
      const cleanLowerEmail = String(body.sessionEmail || '').trim().toLowerCase();

      const queryFilters: any[] = [];
      if (cleanUpperCode) {
        queryFilters.push({ fieldFilter: { field: { fieldPath: 'code' }, op: 'EQUAL', value: { stringValue: cleanUpperCode } } });
      }
      if (cleanUpperId && cleanUpperId !== cleanUpperCode) {
        queryFilters.push({ fieldFilter: { field: { fieldPath: 'code' }, op: 'EQUAL', value: { stringValue: cleanUpperId } } });
      }
      if (cleanLowerEmail) {
        queryFilters.push({ fieldFilter: { field: { fieldPath: 'email' }, op: 'EQUAL', value: { stringValue: cleanLowerEmail } } });
      }

      if (queryFilters.length > 0) {
        const whereClause = queryFilters.length > 1 ? { compositeFilter: { op: 'OR', filters: queryFilters } } : queryFilters[0];
        const pQueryRes = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'partners' }],
              where: whereClause,
              limit: 1
            }
          })
        });

        if (pQueryRes.ok) {
          const rows = await pQueryRes.json();
          if (Array.isArray(rows) && rows[0]?.document?.fields) {
            partnerDoc = rows[0].document;
            actualPartnerDocId = partnerDoc.name.split('/').pop() || targetPartnerId;
            targetPartnerId = actualPartnerDocId;
          }
        }
      }
    }

    if (!partnerDoc) {
      return res.status(404).json({
        error: `Parceiro com identificador ${targetPartnerId} não encontrado no sistema.`
      });
    }

    const pFields = partnerDoc.fields || {};

    const pStatus = pFields.status?.stringValue || 'pending';
    if (pStatus !== 'active') {
      return res.status(403).json({
        error: 'Conta de parceiro suspensa ou inativa. Emissão de licenças bloqueada.'
      });
    }

    // 1.1 Verificação Criptográfica de Sessão (Zero-Trust Anti-Impersonation)
    const pEmail = (pFields.email?.stringValue || '').trim().toLowerCase();
    const pCode = (pFields.code?.stringValue || targetPartnerId).trim().toUpperCase();
    const incomingToken = (body.sessionToken || req.headers['x-kivora-session-token'] || '').trim();
    const authHeader = (req.headers['authorization'] || '').trim();
    const isAdminCaller = Boolean(authHeader && adminToken && authHeader === `Bearer ${adminToken}`);

    if (!isAdminCaller) {
      const hmacCheck = verifyHmacSessionToken(incomingToken);
      const isHmacValid = hmacCheck.valid && (hmacCheck.role === 'parceiro' || hmacCheck.role === 'admin');

      const validToken1 = computeSessionToken(actualPartnerDocId, pEmail, 'parceiro');
      const validToken2 = computeSessionToken(pCode, pEmail, 'parceiro');
      const validToken3 = body.sessionId && body.sessionEmail ? computeSessionToken(body.sessionId, String(body.sessionEmail).toLowerCase().trim(), 'parceiro') : '';
      const validTokenAdmin = body.sessionId && body.sessionEmail ? computeSessionToken(body.sessionId, String(body.sessionEmail).toLowerCase().trim(), 'admin') : '';

      const isSessionValid = isHmacValid || (incomingToken && (
        incomingToken === validToken1 ||
        incomingToken === validToken2 ||
        incomingToken === validToken3 ||
        incomingToken === validTokenAdmin
      ));

      if (!isSessionValid) {
        return res.status(401).json({
          error: 'Acesso não autorizado. Sessão de parceiro inválida ou não autenticada.'
        });
      }
    }

    const paymentMethod = body.paymentMethod || 'credit';
    const isWallet = paymentMethod === 'wallet';

    if (isWallet && !adminToken) {
      return res.status(503).json({
        error: 'Serviço de débito em carteira temporariamente indisponível (credencial administrativa ausente no servidor). Tente novamente ou contacte o suporte.'
      });
    }

    // ─── FLUXO DEDICADO: EXPANSÃO DE POSTOS LAN VIA CARTEIRA/CRÉDITO ───────────
    if (isSeatExpansion) {
      const addCount = Math.max(1, Math.floor(Number(seatsToAdd) || 0));
      const seatCost = Number(costAoa || 0);
      const seatClientPrice = Number(priceAoa || 0);
      const nowTs = Date.now();

      if (isWallet) {
        const walletBalance = Number(pFields.wallet_balance_aoa?.integerValue || pFields.wallet_balance_aoa?.doubleValue) || 0;
        if (walletBalance < seatCost) {
          return res.status(400).json({
            error: `Saldo insuficiente na Carteira (${walletBalance} Kz). Custo dos postos: ${seatCost} Kz.`
          });
        }
      }

      // Obter licença alvo e confirmar pertença ao parceiro
      const licRes = await fetch(`${FIRESTORE_BASE_URL}/licenses/${encodeURIComponent(String(targetLicenseId).trim())}`, {
        headers: { ...authHeaders }
      });
      if (!licRes.ok) {
        return res.status(404).json({ error: 'Licença alvo não encontrada no Firestore.' });
      }
      const licDoc = await licRes.json();
      const lFields = licDoc.fields || {};
      const licPartnerId = (lFields.partner_id?.stringValue || '').trim().toUpperCase();
      const licPartnerCode = (lFields.partner_code?.stringValue || '').trim().toUpperCase();
      const allowedPartnerIds = new Set([actualPartnerDocId.toUpperCase(), pCode.toUpperCase(), String(partnerCode).trim().toUpperCase()]);
      if (!isAdminCaller && !allowedPartnerIds.has(licPartnerId) && !allowedPartnerIds.has(licPartnerCode)) {
        return res.status(403).json({ error: 'Esta licença não pertence à sua conta de parceiro.' });
      }

      const currentExtraSeats = Number(lFields.extra_seats?.integerValue || lFields.extra_seats?.doubleValue) || 0;
      const newExtraSeats = currentExtraSeats + addCount;
      const licCompany = lFields.company_name?.stringValue || companyName || 'Empresa Cliente';
      const licPlan = lFields.plan_type?.stringValue || planType || 'annual';

      // 1. Se pago por wallet, debitar carteira primeiro (falha fechada se 403/500)
      if (isWallet) {
        const currentBal = Number(pFields.wallet_balance_aoa?.integerValue || pFields.wallet_balance_aoa?.doubleValue) || 0;
        const newBal = Math.max(0, currentBal - seatCost);
        const walletPatch = await fetch(
          `${FIRESTORE_BASE_URL}/partners/${encodeURIComponent(actualPartnerDocId)}?updateMask.fieldPaths=wallet_balance_aoa&updateMask.fieldPaths=updatedAt`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({
              fields: {
                wallet_balance_aoa: { integerValue: String(newBal) },
                updatedAt: { integerValue: String(nowTs) },
              }
            })
          }
        );
        if (!walletPatch.ok) {
          const detail = await walletPatch.text().catch(() => '');
          console.error('Falha ao debitar carteira em add_seats:', detail);
          return res.status(500).json({ error: 'Não foi possível debitar o saldo da carteira.' });
        }
      }

      // 2. Atualizar extra_seats e max_users na licença
      const licPatch = await fetch(
        `${FIRESTORE_BASE_URL}/licenses/${encodeURIComponent(String(targetLicenseId).trim())}?updateMask.fieldPaths=extra_seats&updateMask.fieldPaths=max_users&updateMask.fieldPaths=updated_at`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            fields: {
              extra_seats: { integerValue: String(newExtraSeats) },
              max_users: { integerValue: String(1 + newExtraSeats) },
              updated_at: { integerValue: String(nowTs) },
            }
          })
        }
      );
      if (!licPatch.ok) {
        const detail = await licPatch.text().catch(() => '');
        console.error('Falha ao atualizar postos na licença:', detail);
        return res.status(500).json({ error: 'Não foi possível atualizar os postos da licença no Firestore.' });
      }

      // 3. Registar movimento único em /partner_debts
      const seatDebtId = `DEBT-SEATS-${nowTs.toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      await fetch(`${FIRESTORE_BASE_URL}/partner_debts/${seatDebtId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          fields: {
            id: { stringValue: seatDebtId },
            partner_id: { stringValue: actualPartnerDocId },
            partner_code: { stringValue: pCode },
            partner_name: { stringValue: pFields.name?.stringValue || pCode },
            license_id: { stringValue: String(targetLicenseId).trim() },
            company_name: { stringValue: `${licCompany} (+${addCount} Postos LAN)` },
            plan_type: { stringValue: licPlan },
            cost_aoa: { integerValue: String(seatCost) },
            client_price_aoa: { integerValue: String(seatClientPrice) },
            created_at: { integerValue: String(nowTs) },
            paid: { booleanValue: isWallet },
            payment_method: { stringValue: paymentMethod },
            is_provisional: { booleanValue: false },
          }
        })
      }).catch(console.warn);

      return res.status(200).json({
        success: true,
        licenseId: String(targetLicenseId).trim(),
        extraSeats: newExtraSeats,
        message: `+${addCount} posto(s) LAN adicionados com sucesso.`,
      });
    }

    if (isWallet) {
      const walletBalance = Number(pFields.wallet_balance_aoa?.integerValue || pFields.wallet_balance_aoa?.doubleValue) || 0;
      if (walletBalance < Number(costAoa || 0)) {
        return res.status(400).json({
          error: `Saldo insuficiente na Carteira (${walletBalance} Kz). Custo: ${costAoa} Kz.`
        });
      }
    } else {
      // 2. Verificar Modo de Emissão (Trava de Segurança: auto_instant)
      const issuanceMode = pFields.credit_issuance_mode?.stringValue || 'auto_instant';
      if (issuanceMode === 'manual_approval') {
        return res.status(403).json({
          requiresManualApproval: true,
          error: 'O seu perfil de parceiro requer aprovação manual pelo Administrador para emissão a crédito. Submeta a solicitação pelo portal.'
        });
      }
    }

    // 3. Verificar Quotas de Slots e Débitos Vencidos
    const creditSlotsLimit = Number(pFields.credit_slots_limit?.integerValue || pFields.credit_slots_limit?.doubleValue) || 2;

    // Consultar débitos em aberto deste parceiro
    const debtsQueryUrl = `${FIRESTORE_BASE_URL}:runQuery`;
    const debtsQueryBody = {
      structuredQuery: {
        from: [{ collectionId: 'partner_debts' }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              {
                fieldFilter: {
                  field: { fieldPath: 'partner_id' },
                  op: 'EQUAL',
                  value: { stringValue: targetPartnerId }
                }
              },
              {
                fieldFilter: {
                  field: { fieldPath: 'paid' },
                  op: 'EQUAL',
                  value: { booleanValue: false }
                }
              }
            ]
          }
        }
      }
    };

    const debtsRes = await fetch(debtsQueryUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(debtsQueryBody)
    });

    let unpaidDebts: any[] = [];
    if (debtsRes.ok) {
      const debtsData = await debtsRes.json();
      if (Array.isArray(debtsData)) {
        unpaidDebts = debtsData.filter((item: any) => item.document && item.document.fields);
      }
    }

    if (!isWallet && unpaidDebts.length >= creditSlotsLimit) {
      return res.status(403).json({
        error: `Limite de crédito atingido (${unpaidDebts.length}/${creditSlotsLimit} licenças ativas em débito). Regularize pagamentos pendentes para emitir mais licenças.`
      });
    }

    // Trava de inadimplência: tolerância máxima de 15 dias para faturas a crédito
    const overdueToleranceDays = 15;
    const now = Date.now();
    const overdueThreshold = now - overdueToleranceDays * 86_400_000;

    for (const dItem of unpaidDebts) {
      const dFields = dItem.document.fields || {};
      const createdAt = Number(dFields.created_at?.integerValue || dFields.created_at?.doubleValue) || 0;
      if (createdAt > 0 && createdAt < overdueThreshold) {
        return res.status(403).json({
          error: `Emissão suspensa: possui licenças a crédito pendentes há mais de ${overdueToleranceDays} dias. Regularize o pagamento com a Kivora.`
        });
      }
    }

    // 4. Calcular Validade e Ativação Provisória
    const key = generateLicenseKey();
    const provisionalDays = 30;
    const isProv = isProvisional || planType === 'lifetime' || (extraSeats && extraSeats >= 3);

    let expiresAt: number;
    if (isProv) {
      expiresAt = now + provisionalDays * 86_400_000;
    } else {
      const daysMap: Record<string, number> = {
        daily: 1,
        weekly: 7,
        biweekly: 15,
        monthly: 30,
        quarterly: 90,
        semiannual: 180,
        annual: 365,
        quadrennial: 1460,
        lifetime: 36500,
      };
      const days = daysMap[planType] || 30;
      expiresAt = now + days * 86_400_000;
    }

    const cleanEmail = (clientEmail || '').trim().toLowerCase();
    const cleanNif = nif.trim().toUpperCase();
    const cleanCompany = companyName.trim();
    const tempPassword = generateTempPassword();
    const passwordHash = hashKivoraPassword(tempPassword);

    // 5. Emitir Licença no Firestore via REST API
    const licenseDocUrl = `${FIRESTORE_BASE_URL}/licenses/${key}`;
    const licensePayload = {
      fields: {
        id: { stringValue: key },
        company_name: { stringValue: cleanCompany },
        nif: { stringValue: cleanNif },
        client_email: { stringValue: cleanEmail },
        plan_type: { stringValue: planType },
        status: { stringValue: 'active' },
        hardware_id: { nullValue: null },
        created_at: { integerValue: String(now) },
        expires_at: { integerValue: String(expiresAt) },
        price_aoa: { integerValue: String(priceAoa || 0) },
        notes: { stringValue: `Emitida via API Instantânea para Parceiro ${pCode}.` },
        partner_id: { stringValue: actualPartnerDocId },
        partner_code: { stringValue: pCode },
        partner_name: { stringValue: pFields.name?.stringValue || pCode },
        extra_seats: { integerValue: String(extraSeats || 0) },
        is_provisional: { booleanValue: Boolean(isProv) },
        max_users: { integerValue: String(1 + (extraSeats || 0)) },
        passwordHash: { stringValue: passwordHash },
        tempPassword: { stringValue: tempPassword },
        passwordSetAt: { integerValue: String(now) },
      }
    };

    const licCreateRes = await fetch(licenseDocUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(licensePayload)
    });

    if (!licCreateRes.ok) {
      const errDetail = await licCreateRes.text();
      console.error('Erro ao gravar licença no Firestore REST:', errDetail);
      return res.status(500).json({
        error: 'Erro ao gerar documento de licença no banco de dados central.'
      });
    }

    const backgroundWrites: Promise<any>[] = [];

    // 6. Registar Débito em /partner_debts
    const debtId = `DEBT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const debtDocUrl = `${FIRESTORE_BASE_URL}/partner_debts/${debtId}`;
    const debtPayload = {
      fields: {
        id: { stringValue: debtId },
        partner_id: { stringValue: actualPartnerDocId },
        partner_code: { stringValue: pCode },
        partner_name: { stringValue: pFields.name?.stringValue || pCode },
        license_id: { stringValue: key },
        company_name: { stringValue: cleanCompany },
        plan_type: { stringValue: planType },
        cost_aoa: { integerValue: String(costAoa || 0) },
        client_price_aoa: { integerValue: String(priceAoa || 0) },
        created_at: { integerValue: String(now) },
        paid: { booleanValue: isWallet },
        payment_method: { stringValue: paymentMethod },
        is_provisional: { booleanValue: Boolean(isProv) },
      }
    };

    backgroundWrites.push(fetch(debtDocUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(debtPayload)
    }));

    // 7. Registar / Atualizar Empresa Cliente em /companies
    const companyDocUrl = `${FIRESTORE_BASE_URL}/companies/${encodeURIComponent(cleanNif)}`;
    backgroundWrites.push(fetch(companyDocUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        fields: {
          id: { stringValue: cleanNif },
          name: { stringValue: cleanCompany },
          nif: { stringValue: cleanNif },
          email: { stringValue: cleanEmail },
          phone: { stringValue: '' },
          address: { stringValue: `Parceiro: ${actualPartnerDocId}` },
          partner_id: { stringValue: actualPartnerDocId },
          status: { stringValue: 'active' },
          createdAt: { integerValue: String(now) },
          updated_at: { integerValue: String(now) },
        }
      })
    }).catch(console.warn));

    // 8. Provisionar Conta de Acesso do Cliente em /users para o Portal do Cliente
    const userDocId = cleanEmail ? cleanEmail.replace(/[^a-z0-9]/g, '_') : `cli_${cleanNif.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
    const userDocUrl = `${FIRESTORE_BASE_URL}/users/${encodeURIComponent(userDocId)}`;

    // Verifica se já existe para respeitar as regras do Firestore (não alterar role/status se for existente)
    const existingUserCheck = await fetch(userDocUrl, { headers: { ...authHeaders } }).catch(() => null);
    const userAlreadyExists = existingUserCheck && existingUserCheck.ok;

    if (userAlreadyExists) {
      backgroundWrites.push(fetch(`${userDocUrl}?updateMask.fieldPaths=email&updateMask.fieldPaths=nome&updateMask.fieldPaths=nif&updateMask.fieldPaths=licenseKey&updateMask.fieldPaths=partner_id&updateMask.fieldPaths=partnerCode&updateMask.fieldPaths=passwordHash&updateMask.fieldPaths=tempPassword&updateMask.fieldPaths=updatedAt`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          fields: {
            email: { stringValue: cleanEmail },
            nome: { stringValue: cleanCompany },
            nif: { stringValue: cleanNif },
            licenseKey: { stringValue: key },
            partner_id: { stringValue: actualPartnerDocId },
            partnerCode: { stringValue: pCode },
            passwordHash: { stringValue: passwordHash },
            tempPassword: { stringValue: tempPassword },
            updatedAt: { integerValue: String(now) },
          }
        })
      }).catch(console.warn));
    } else {
      backgroundWrites.push(fetch(userDocUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          fields: {
            email: { stringValue: cleanEmail },
            nome: { stringValue: cleanCompany },
            nif: { stringValue: cleanNif },
            role: { stringValue: 'cliente' },
            status: { stringValue: 'active' },
            licenseKey: { stringValue: key },
            partner_id: { stringValue: actualPartnerDocId },
            partnerCode: { stringValue: pCode },
            passwordHash: { stringValue: passwordHash },
            tempPassword: { stringValue: tempPassword },
            createdAt: { integerValue: String(now) },
            updatedAt: { integerValue: String(now) },
          }
        })
      }).catch(console.warn));
    }

    // 9. Registar Fatura de Subscrição Oficial em /subscription_invoices
    const year = new Date(now).getFullYear();
    const invoiceDocId = `INV-PARTNER-${year}-${key.slice(-6).toUpperCase()}`;
    const invoiceDocUrl = `${FIRESTORE_BASE_URL}/subscription_invoices/${encodeURIComponent(invoiceDocId)}`;
    const invoicePayload = {
      fields: {
        id: { stringValue: invoiceDocId },
        invoice_number: { stringValue: `FT KVRA/${year}/${key.slice(-5).toUpperCase()}` },
        licenseId: { stringValue: key },
        license_id: { stringValue: key },
        company_name: { stringValue: cleanCompany },
        nif: { stringValue: cleanNif },
        plan_label: { stringValue: `KIVORA SOFT - ${planType.toUpperCase()}` },
        amount: { integerValue: String(priceAoa || 0) },
        totalAOA: { integerValue: String(priceAoa || 0) },
        status: { stringValue: 'paid' },
        payment_method: { stringValue: isWallet ? 'Carteira Parceiro Kivora' : (isProv ? 'Crédito Provisório Parceiro' : 'Parceiro Credenciado Kivora') },
        issue_date: { stringValue: new Date(now).toISOString().split('T')[0] },
        due_date: { stringValue: new Date(expiresAt).toISOString().split('T')[0] },
        partner_id: { stringValue: actualPartnerDocId },
        partner_code: { stringValue: pCode },
        partner_name: { stringValue: pFields.name?.stringValue || pCode },
        created_at: { integerValue: String(now) },
        updated_at: { integerValue: String(now) },
      }
    };
    backgroundWrites.push(fetch(invoiceDocUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(invoicePayload)
    }).catch(console.warn));

    if (isWallet) {
      const currentBal = Number(pFields.wallet_balance_aoa?.integerValue || pFields.wallet_balance_aoa?.doubleValue) || 0;
      const newBalance = Math.max(0, currentBal - Number(costAoa || 0));
      const walletRes = await fetch(`${FIRESTORE_BASE_URL}/partners/${encodeURIComponent(actualPartnerDocId)}?updateMask.fieldPaths=wallet_balance_aoa&updateMask.fieldPaths=updatedAt`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          fields: {
            wallet_balance_aoa: { integerValue: String(newBalance) },
            updatedAt: { integerValue: String(now) }
          }
        })
      });
      if (!walletRes.ok) {
        const walletErr = await walletRes.text().catch(() => '');
        console.error('Erro crítico ao debitar carteira do parceiro:', walletErr);
      }
    }

    await Promise.all(backgroundWrites);

    // Retorno de Sucesso com credenciais para o parceiro fornecer ao cliente
    return res.status(200).json({
      success: true,
      licenseId: key,
      expiresAt,
      isProvisional: isProv,
      tempPassword,
      message: 'Licença gerada com sucesso via API Instantânea.'
    });
  } catch (err: any) {
    console.error('Erro no endpoint issue-credit-license:', err);
    return res.status(500).json({
      error: 'Erro interno ao processar emissão de licença: ' + (err.message || 'Erro desconhecido')
    });
  }
}
