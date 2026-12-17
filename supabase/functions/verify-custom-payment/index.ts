// Supabase Edge Function: verify-custom-payment
// Deploy: supabase functions deploy verify-custom-payment
// Requires env vars RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
//
// Checks the Razorpay signature, confirms the captured payment with Razorpay,
// then writes the invoice record to custom_payments. No plan or access change.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Invoice number from the IST payment date plus the last 6 characters of the Razorpay payment ID.
function invoiceNumber(paidAt: Date, paymentId: string): string {
  const ist = new Date(paidAt.getTime() + 5.5 * 60 * 60 * 1000);
  const ymd = ist.toISOString().slice(0, 10).replace(/-/g, '');
  return `NSCP-${ymd}-${paymentId.slice(-6).toUpperCase()}`;
}

// Payment method details. Card: network and last 4 digits only, never the full number.
function methodDetail(p: any): { method: string; detail: Record<string, unknown> } {
  switch (p.method) {
    case 'upi': return { method: 'UPI', detail: { vpa: p.vpa || null } };
    case 'card': return { method: 'Card', detail: { network: p.card?.network || null, type: p.card?.type || null, last4: p.card?.last4 || null, issuer: p.card?.issuer || null } };
    case 'netbanking': return { method: 'Net banking', detail: { bank: p.bank || null } };
    case 'wallet': return { method: 'Wallet', detail: { wallet: p.wallet || null } };
    default: return { method: p.method || 'Unknown', detail: {} };
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing auth' }, 401);

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: userData, error: userErr } = await supabaseClient.auth.getUser();
    if (userErr || !userData?.user) return json({ error: 'Not authenticated' }, 401);

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await req.json();
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return json({ error: 'Missing payment details' }, 400);
    }

    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!keyId || !keySecret) return json({ error: 'Payment gateway not configured' }, 500);

    const expectedSig = await hmacHex(keySecret, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (expectedSig !== razorpay_signature) return json({ error: 'Payment verification failed' }, 400);

    const auth = `Basic ${btoa(`${keyId}:${keySecret}`)}`;

    // The order was created by our server, so its notes hold the customer details we trust.
    const orderRes = await fetch(`https://api.razorpay.com/v1/orders/${razorpay_order_id}`, { headers: { Authorization: auth } });
    if (!orderRes.ok) return json({ error: 'Could not confirm order. Contact support with payment ID: ' + razorpay_payment_id }, 502);
    const order = await orderRes.json();
    const notes = order.notes || {};
    if (notes.kind !== 'custom' || notes.user_id !== userData.user.id) return json({ error: 'Order does not belong to this account' }, 403);

    const payRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, { headers: { Authorization: auth } });
    if (!payRes.ok) return json({ error: 'Could not confirm payment. Contact support with payment ID: ' + razorpay_payment_id }, 502);
    const payment = await payRes.json();
    if (payment.order_id !== razorpay_order_id || payment.status !== 'captured' || payment.amount !== order.amount) {
      return json({ error: 'Payment not confirmed' }, 400);
    }

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // Already recorded (for example, the page was refreshed): return the existing invoice.
    const { data: existing } = await supabaseAdmin.from('custom_payments').select('*').eq('razorpay_payment_id', razorpay_payment_id).maybeSingle();
    if (existing) return json({ success: true, invoice: existing });

    const paidAt = new Date(payment.created_at * 1000);
    const { method, detail } = methodDetail(payment);

    const row = {
      user_id: userData.user.id,
      invoice_no: invoiceNumber(paidAt, razorpay_payment_id),
      customer_name: notes.customer_name || '',
      customer_address: notes.customer_address || '',
      customer_mobile: notes.customer_mobile || '',
      customer_email: notes.customer_email || payment.email || null,
      amount_paise: payment.amount,
      currency: payment.currency || 'INR',
      razorpay_order_id,
      razorpay_payment_id,
      payment_method: method,
      payment_detail: detail,
      paid_at: paidAt.toISOString(),
    };

    const { data: inserted, error: insertErr } = await supabaseAdmin.from('custom_payments').insert(row).select('*').single();
    if (insertErr) {
      console.error('custom_payments insert error:', insertErr);
      return json({ error: 'Payment received but the invoice could not be saved. Contact support with payment ID: ' + razorpay_payment_id }, 500);
    }

    return json({ success: true, invoice: inserted });
  } catch (err) {
    console.error('verify-custom-payment error:', err);
    return json({ error: 'Something went wrong. Contact support.' }, 500);
  }
});
