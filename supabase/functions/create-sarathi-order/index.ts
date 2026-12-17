// Supabase Edge Function: create-sarathi-order
// Deploy: supabase functions deploy create-sarathi-order
// Requires env vars RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET
//
// Change (custom amount): the customer may pay more than the plan price.
// Body: { plan: string, amount?: number }  amount is in rupees, optional.
// The amount must be a whole number of rupees and at least the plan price.
// Plan length and entitlements are unchanged.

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
};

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

    const body = await req.json();
    const plan = body?.plan;
    const planPrice = PLAN_PRICES[plan];
    if (!planPrice) {
      return new Response(JSON.stringify({ error: 'Invalid plan' }), { status: 400, headers: corsHeaders });
    }

    // Optional custom amount (rupees). Absent or null means the plan price.
    let amountRupees = planPrice;
    if (body.amount !== undefined && body.amount !== null) {
      const requested = Number(body.amount);
      if (!Number.isInteger(requested) || requested <= 0) {
        return new Response(JSON.stringify({ error: 'Enter a whole rupee amount' }), { status: 400, headers: corsHeaders });
      }
      if (requested < planPrice) {
        return new Response(JSON.stringify({ error: `Amount must be at least ₹${planPrice} for this plan` }), { status: 400, headers: corsHeaders });
      }
      amountRupees = requested;
    }

    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!keyId || !keySecret) {
      return new Response(JSON.stringify({ error: 'Payment gateway not configured' }), { status: 500, headers: corsHeaders });
    }

    const amountPaise = Math.round(amountRupees * 100);
    const auth = btoa(`${keyId}:${keySecret}`);

    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt: `sarathi_${userData.user.id.slice(0, 8)}_${Date.now()}`,
        notes: { plan, user_id: userData.user.id, plan_price: String(planPrice) },
      }),
    });

    if (!rzpRes.ok) {
      const errText = await rzpRes.text();
      console.error('Razorpay order error:', errText);
      return new Response(JSON.stringify({ error: 'Could not create payment order' }), { status: 500, headers: corsHeaders });
    }

    const order = await rzpRes.json();
    // amount is returned in paise, as Razorpay Checkout expects.
    return new Response(JSON.stringify({ orderId: order.id, amount: order.amount, keyId, plan }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('create-sarathi-order error:', err);
    return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), { status: 500, headers: corsHeaders });
  }
});
