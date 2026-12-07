import nodemailer from 'nodemailer';
import crypto from 'crypto';

// In-memory rate limiting map (IP -> timestamps[])
const rateLimitMap = new Map<string, number[]>();

function isRateLimited(clientIp: string, maxRequests = 15, windowMs = 60000): boolean {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(clientIp) || []).filter((t) => now - t < windowMs);
  
  if (timestamps.length >= maxRequests) {
    return true;
  }
  
  timestamps.push(now);
  rateLimitMap.set(clientIp, timestamps);

  // Periodic cleanup if map grows
  if (rateLimitMap.size > 1000) {
    for (const [ip, list] of rateLimitMap.entries()) {
      const active = list.filter((t) => now - t < windowMs);
      if (active.length === 0) rateLimitMap.delete(ip);
      else rateLimitMap.set(ip, active);
    }
  }

  return false;
}

interface ServerEmailConfig {
  provider: 'gmail' | 'resend' | 'sendgrid' | 'smtp';
  apiKey: string;
  smtpPass: string;
  senderEmail: string;
  senderName: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
}

let cachedServerConfig: { config: ServerEmailConfig; expiresAt: number } | null = null;

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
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

async function getFirestoreEmailConfig(): Promise<ServerEmailConfig | null> {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || 'firebase-adminsdk-fbsvc@faturasimples.iam.gserviceaccount.com';
  const rawKey = process.env.FIREBASE_PRIVATE_KEY || '';
  if (!clientEmail || !rawKey) return null;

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
  if (!tokenRes.ok || !tokenData.access_token) return null;

  const proj = process.env.FIREBASE_PROJECT_ID || 'faturasimples';
  const docUrl = `https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/settings/email_config`;
  const docResp = await fetch(docUrl, {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!docResp.ok) return null;

  const data = await docResp.json().catch(() => ({}));
  const f = data.fields || {};

  const rawSenderName = (f.senderName?.stringValue || 'Kivora Soft').trim();
  const normalizedSenderName = rawSenderName === 'KIVORA SOFT' ? 'Kivora Soft' : rawSenderName;

  return {
    provider: (f.provider?.stringValue || 'gmail') as any,
    apiKey: f.apiKey?.stringValue || '',
    smtpPass: f.smtpPass?.stringValue || f.apiKey?.stringValue || '',
    senderEmail: f.senderEmail?.stringValue || 'kivora.angola@gmail.com',
    senderName: normalizedSenderName,
    smtpHost: f.smtpHost?.stringValue || 'smtp.gmail.com',
    smtpPort: Number(f.smtpPort?.integerValue) || 465,
    smtpUser: f.smtpUser?.stringValue || f.senderEmail?.stringValue || 'kivora.angola@gmail.com',
  };
}

async function resolveServerEmailConfig(): Promise<ServerEmailConfig> {
  const now = Date.now();
  if (cachedServerConfig && cachedServerConfig.expiresAt > now) {
    return cachedServerConfig.config;
  }

  try {
    const fsConfig = await getFirestoreEmailConfig();
    if (fsConfig && (fsConfig.apiKey || fsConfig.smtpPass)) {
      cachedServerConfig = { config: fsConfig, expiresAt: now + 5 * 60 * 1000 };
      return fsConfig;
    }
  } catch (err) {
    console.warn('Falha ao obter email_config do Firestore:', err);
  }

  const envPass = (process.env.SMTP_PASS || process.env.VITE_SMTP_PASS || '').trim();
  const envUser = (process.env.SMTP_USER || process.env.VITE_SMTP_USER || 'kivora.angola@gmail.com').trim();
  const envConfig: ServerEmailConfig = {
    provider: 'gmail',
    apiKey: envPass,
    smtpPass: envPass,
    senderEmail: envUser,
    senderName: 'Kivora Soft',
    smtpHost: process.env.SMTP_HOST || 'smtp.gmail.com',
    smtpPort: Number(process.env.SMTP_PORT) || 465,
    smtpUser: envUser,
  };

  cachedServerConfig = { config: envConfig, expiresAt: now + 60 * 1000 };
  return envConfig;
}

// Vercel Serverless Function: /api/send-email
export default async function handler(req: any, res: any) {
  // Validação de Origem (Anti-CSRF / Anti-Open-Relay) e CORS Seguro conforme W3C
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
    return res.status(403).json({ error: 'Acesso negado: Origem não autorizada para envio de e-mails.' });
  }

  const originHeader = isAllowedOrigin && req.headers['origin']
    ? req.headers['origin']
    : 'https://kivora.visualsoftware.dev';

  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', originHeader);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').toString().split(',')[0].trim();

  // 1. Rate Limiting Protection (Anti-DDoS / Anti-Brute-Force)
  if (isRateLimited(clientIp, 15, 60000)) {
    return res.status(429).json({ error: 'Demasiadas tentativas de envio. Por favor, aguarde um minuto e tente novamente.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {}
  }

  const { provider, apiKey, from, to, subject, html, text, smtpHost, smtpPort, smtpUser, smtpPass, senderEmail, senderName, hp_field, website_url, _gotcha } = body || {};

  // 2. Honeypot Anti-Bot Filter (Se preenchido por um bot invisível, responder com sucesso simulado sem disparar SMTP)
  if (hp_field || website_url || _gotcha) {
    return res.status(200).json({ success: true, messageId: `filtered-${Date.now()}` });
  }

  // 3. Validação estrita de destinatários (Prevenção de Open-Relay / Spam)
  const recipients: string[] = Array.isArray(to) ? to : (typeof to === 'string' ? [to] : []);
  if (recipients.length === 0 || recipients.length > 50) {
    return res.status(400).json({ error: 'Lista de destinatários inválida (máximo 50 por envio).' });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const r of recipients) {
    if (typeof r !== 'string' || !emailRegex.test(r.trim()) || r.length > 254) {
      return res.status(400).json({ error: `Endereço de e-mail inválido: ${String(r).slice(0, 30)}` });
    }
  }

  // 4. Validação de Assunto e Tamanho do Conteúdo
  if (!subject || typeof subject !== 'string' || subject.length > 300) {
    return res.status(400).json({ error: 'Assunto do e-mail inválido ou excede 300 caracteres.' });
  }

  const bodyContent = (html || '') + (text || '');
  if (bodyContent.length > 500000) {
    return res.status(413).json({ error: 'Conteúdo do e-mail excede o limite de segurança de 500KB.' });
  }

  // 5. Resolução Segura de Credenciais (Prioriza configuração autoritativa do servidor/Firestore
  //    para impedir que o fallback anónimo do browser sobreponha provedor/SMTP reais)
  const serverConfig = await resolveServerEmailConfig();
  const hasExplicitClientCreds = Boolean((apiKey && String(apiKey).trim()) || (smtpPass && String(smtpPass).trim()));
  const useClientOverride = hasExplicitClientCreds;

  const effectiveProvider = (useClientOverride ? (provider || serverConfig.provider) : (serverConfig.provider || provider)) || 'gmail';
  const effectiveKey = ((useClientOverride ? (apiKey || smtpPass) : (serverConfig.apiKey || serverConfig.smtpPass || apiKey || smtpPass)) || '').trim();
  const effectiveSenderEmail = ((useClientOverride ? (senderEmail || serverConfig.senderEmail) : (serverConfig.senderEmail || senderEmail)) || 'kivora.angola@gmail.com').trim();
  const rawEffectiveName = ((useClientOverride ? (senderName || serverConfig.senderName) : (serverConfig.senderName || senderName)) || 'Kivora Soft').trim();
  const effectiveSenderName = rawEffectiveName === 'KIVORA SOFT' ? 'Kivora Soft' : rawEffectiveName;
  const effectiveHost = ((useClientOverride ? (smtpHost || serverConfig.smtpHost) : (serverConfig.smtpHost || smtpHost)) || 'smtp.gmail.com').trim();
  const effectivePort = Number((useClientOverride ? (smtpPort || serverConfig.smtpPort) : (serverConfig.smtpPort || smtpPort)) || 465);
  const effectiveUser = ((useClientOverride ? (smtpUser || serverConfig.smtpUser) : (serverConfig.smtpUser || smtpUser)) || effectiveSenderEmail).trim();

  // Proteção Anti-SSRF: Bloqueio estrito de IPs privados/locais e metadados de nuvem
  const blockedHostRegex = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|0\.|::1|fd|fe80)/i;
  if (blockedHostRegex.test(effectiveHost) || effectiveHost.includes(':') || effectiveHost.includes('/') || effectiveHost.includes('\\')) {
    return res.status(400).json({ error: 'Servidor SMTP especificado não é permitido por razões de segurança.' });
  }

  // Sanitização de Assunto contra CRLF Injection
  const cleanSubject = String(subject).replace(/[\r\n]+/g, ' ').trim();

  if (!effectiveKey && effectiveProvider !== 'smtp') {
    return res.status(500).json({ error: 'Credenciais de e-mail não configuradas no servidor Vercel. Configure SMTP_PASS e SMTP_USER nas variáveis de ambiente do projeto.' });
  }

  // 6. Geração de Texto Puro para Prevenção de Filtro Anti-Spam (MIME Multipart Completo)
  const plainText = text || (html ? html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*[\/]?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+\n/g, '\n\n')
    .trim() : '');

  try {
    // ── PROVEDOR 1: GOOGLE GMAIL OFICIAL OU SMTP DIRETO ──
    if (effectiveProvider === 'gmail' || effectiveProvider === 'smtp') {
      const isSecure = effectivePort === 465;
      const cleanPass = effectiveKey.replace(/\s+/g, '');
      const isGmailSmtp = effectiveHost.toLowerCase().includes('gmail.com') || effectiveUser.toLowerCase().endsWith('@gmail.com');

      // Em ambiente serverless (Vercel/Lambda), pool: false previne sockets mortos/congelados
      const transporter = nodemailer.createTransport({
        pool: false,
        host: effectiveHost,
        port: effectivePort,
        secure: isSecure,
        auth: {
          user: effectiveUser,
          pass: cleanPass,
        },
        tls: {
          rejectUnauthorized: isGmailSmtp ? true : false
        }
      } as any);

      const isBulk = Boolean(body.isBulk || body.isNewsletter);
      const senderDomain = effectiveUser.includes('@') ? effectiveUser.split('@')[1].toLowerCase().trim() : 'visualsoftware.dev';

      // Cabeçalhos mínimos e naturais: evita triggers de spam (FORGED_MUA_GMAIL, X-Entity-Ref-ID, Priority artificial)
      const cleanHeaders: Record<string, string> = {};
      if (isBulk) {
        cleanHeaders['List-Unsubscribe'] = `<mailto:${effectiveUser}?subject=unsubscribe>`;
        cleanHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
        cleanHeaders['Precedence'] = 'bulk';
      }

      const explicitReplyTo = (typeof body.replyTo === 'string' && body.replyTo.includes('@')) ? body.replyTo.trim() : '';
      const useReplyTo = explicitReplyTo && explicitReplyTo.toLowerCase() !== effectiveUser.toLowerCase() ? explicitReplyTo : undefined;

      const sendSingle = async (recipientEmail: string) => {
        const mailOptions: any = {
          from: `"${effectiveSenderName}" <${effectiveUser}>`,
          to: recipientEmail.trim(),
          subject: cleanSubject,
          html,
          text: plainText,
          date: new Date(),
          envelope: {
            from: effectiveUser,
            to: recipientEmail.trim(),
          },
          ...(useReplyTo ? { replyTo: useReplyTo } : {}),
          // Para Gmail SMTP oficial, omite messageId customizado para que o Google assine o seu Message-ID autêntico via DKIM
          ...(!isGmailSmtp ? { messageId: `<${Date.now()}.${crypto.randomBytes(8).toString('hex')}@${senderDomain}>` } : {}),
          ...(Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {}),
        };

        return transporter.sendMail(mailOptions);
      };

      if (recipients.length === 1) {
        const info = await sendSingle(recipients[0]);
        return res.status(200).json({ success: true, messageId: info.messageId || `gmail-${Date.now()}` });
      } else {
        // Envio sequencial cadenciado (anti-throttling / anti-spam no Gmail SMTP)
        let successCount = 0;
        let firstError: any = null;
        for (let i = 0; i < recipients.length; i++) {
          try {
            await sendSingle(recipients[i]);
            successCount++;
          } catch (err) {
            if (!firstError) firstError = err;
          }
          if (i < recipients.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        if (successCount === 0) {
          throw firstError || new Error('Falha no envio de e-mails para todos os destinatários.');
        }
        return res.status(200).json({ success: true, count: successCount, total: recipients.length });
      }
    }

    // ── PROVEDOR 2: SENDGRID API ────────────────────────────────────────────────
    if (effectiveProvider === 'sendgrid') {
      const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${effectiveKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: recipients.map((e: string) => ({ to: [{ email: e }] })),
          from: typeof from === 'string' ? { email: from } : { email: effectiveSenderEmail, name: effectiveSenderName },
          reply_to: { email: effectiveUser },
          subject,
          content: [
            { type: 'text/plain', value: plainText },
            { type: 'text/html', value: html }
          ],
        }),
      });

      if (!response.ok) {
        const errData: any = await response.json().catch(() => ({}));
        return res.status(response.status).json({
          error: errData?.errors?.[0]?.message || `Erro no envio via SendGrid (HTTP ${response.status})`
        });
      }

      return res.status(200).json({ success: true, messageId: `sg-${Date.now()}` });
    }

    // ── PROVEDOR 3: RESEND API ──────────────────────────────────────────────────
    const fromResend = typeof from === 'string' ? from : `"${effectiveSenderName}" <${effectiveSenderEmail}>`;
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${effectiveKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromResend,
        to: recipients,
        reply_to: effectiveUser,
        subject,
        html,
        text: plainText,
      }),
    });

    const data: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(response.status).json({
        error: data.message || `Erro no envio via Resend (HTTP ${response.status})`
      });
    }

    return res.status(200).json({ success: true, messageId: data.id });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Erro interno no servidor de envio.' });
  }
}
