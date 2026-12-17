// Supabase Edge Function: verify-sarathi-payment
// Deploy: supabase functions deploy verify-sarathi-payment
// Requires env vars RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
//
// The recorded amount is what Razorpay captured. It must be at least the plan price.
// Added: unlimited_lifetime (₹25,000, 1200 months = 100 years, non-refundable).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const PLAN_PRICES: Record<string, number> = {
  sarathi_1m: 50,
  sarathi_6m: 275,
  sarathi_12m: 500,
  unlimited_1m: 199,
  unlimited_6m: 999,
  unlimited_12m: 1799,
  unlimited_lifetime: 25000,
};
const PLAN_MONTHS: Record<string, number> = {
  sarathi_1m: 1, sarathi_6m: 6, sarathi_12m: 12,
  unlimited_1m: 1, unlimited_6m: 6, unlimited_12m: 12,
  unlimited_lifetime: 1200,
};
const PLAN_TIER: Record<string, string> = {
  sarathi_1m: 'sarathi', sarathi_6m: 'sarathi', sarathi_12m: 'sarathi',
  unlimited_1m: 'unlimited', unlimited_6m: 'unlimited', unlimited_12m: 'unlimited',
  unlimited_lifetime: 'unlimited',
};
// ₹150 plan and lifetime plan = no refund. Everything else = 50% refund eligible within 7 days.
const REFUND_ELIGIBLE_PLANS = new Set(['sarathi_6m', 'sarathi_12m', 'unlimited_1m', 'unlimited_6m', 'unlimited_12m']);

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing auth' }), { status: 401, headers: corsHeaders });
    }

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: userData, error: userErr } = await supabaseClient.auth.getUser();
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401, headers: corsHeaders });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, plan } = await req.json();
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !PLAN_PRICES[plan]) {
      return new Response(JSON.stringify({ error: 'Missing or invalid details' }), { status: 400, headers: corsHeaders });
    }

    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!keyId || !keySecret) {
      return new Response(JSON.stringify({ error: 'Payment gateway not configured' }), { status: 500, headers: corsHeaders });
    }

    const expectedSig = await hmacHex(keySecret, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (expectedSig !== razorpay_signature) {
      return new Response(JSON.stringify({ error: 'Payment verification failed' }), { status: 400, headers: corsHeaders });
    }

    // Read the captured payment from Razorpay, so the recorded amount is what was actually paid.
    const payRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
      headers: { 'Authorization': `Basic ${btoa(`${keyId}:${keySecret}`)}` },
    });
    if (!payRes.ok) {
      console.error('Razorpay payment fetch error:', await payRes.text());
      return new Response(JSON.stringify({ error: 'Could not confirm payment. Contact support with payment ID: ' + razorpay_payment_id }), { status: 502, headers: corsHeaders });
    }
    const payment = await payRes.json();
    if (payment.order_id !== razorpay_order_id || payment.status !== 'captured') {
      return new Response(JSON.stringify({ error: 'Payment not confirmed' }), { status: 400, headers: corsHeaders });
    }

    const amount = payment.amount / 100; // paise to rupees
    const planPrice = PLAN_PRICES[plan];
    if (amount < planPrice) {
      return new Response(JSON.stringify({ error: `Paid amount is below the plan price of ₹${planPrice}` }), { status: 400, headers: corsHeaders });
    }

    const userId = userData.user.id;
    const months = PLAN_MONTHS[plan];
    const tier = PLAN_TIER[plan];

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // Extend from existing expiry if still active, else from now
    const { data: existingUsage } = await supabaseAdmin.from('sarathi_usage').select('subscription_expires_at').eq('user_id', userId).maybeSingle();
    const now = new Date();
    const currentExpiry = existingUsage?.subscription_expires_at ? new Date(existingUsage.subscription_expires_at) : null;
    const base = currentExpiry && currentExpiry > now ? currentExpiry : now;
    const newExpiry = new Date(base);
    newExpiry.setMonth(newExpiry.getMonth() + months);

    const { error: usageErr } = await supabaseAdmin.from('sarathi_usage').upsert({
      user_id: userId,
      plan: tier,
      subscription_expires_at: newExpiry.toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' });

    if (usageErr) {
      console.error('Usage upsert error:', usageErr);
      return new Response(JSON.stringify({ error: 'Payment verified but subscription could not be activated. Contact support.' }), { status: 500, headers: corsHeaders });
    }

    const { error: paymentErr } = await supabaseAdmin.from('sarathi_payments').insert({
      user_id: userId,
      plan,
      amount,
      razorpay_payment_id,
      razorpay_order_id,
      refund_eligible: REFUND_ELIGIBLE_PLANS.has(plan),
    });
    if (paymentErr) {
      // Subscription is already active; record the failure but do not undo it.
      console.error('Payment record insert error:', paymentErr);
    }

    return new Response(JSON.stringify({ success: true, plan, amount, expires_at: newExpiry.toISOString() }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('verify-sarathi-payment error:', err);
    return new Response(JSON.stringify({ error: 'Something went wrong. Contact support.' }), { status: 500, headers: corsHeaders });
  }
});
