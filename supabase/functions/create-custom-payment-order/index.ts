// Supabase Edge Function: create-custom-payment-order
// Deploy: supabase functions deploy create-custom-payment-order
// Requires env vars RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, SUPABASE_URL, SUPABASE_ANON_KEY
//
// Custom payment: any amount from Rs 50 up to Rs 50,000, no plan or access change.
// Body: { amount (rupees, whole number), customer_name, customer_address, customer_mobile, customer_email? }
// The customer details are stored on the Razorpay order (server-created), so the verify step can trust them.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MIN_RUPEES = 50;
const MAX_RUPEES = 50000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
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

    const body = await req.json();

    const amountRupees = Number(body.amount);
    if (!Number.isInteger(amountRupees) || amountRupees < MIN_RUPEES) {
      return json({ error: `Enter a whole amount of at least ₹${MIN_RUPEES}` }, 400);
    }
    if (amountRupees > MAX_RUPEES) {
      return json({ error: `The maximum payment is ₹${MAX_RUPEES.toLocaleString('en-IN')}` }, 400);
    }

    const name = String(body.customer_name || '').trim();
    if (name.length < 2 || name.length > 100) return json({ error: 'Enter your full name' }, 400);

    const address = String(body.customer_address || '').trim();
    if (address.length < 5 || address.length > 300) return json({ error: 'Enter your address' }, 400);

    const mobile = String(body.customer_mobile || '').replace(/[\s-]/g, '').replace(/^\+?91/, '');
    if (!/^[6-9]\d{9}$/.test(mobile)) return json({ error: 'Enter a valid 10-digit mobile number' }, 400);

    const email = String(body.customer_email || '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Enter a valid email address' }, 400);

    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!keyId || !keySecret) return json({ error: 'Payment gateway not configured' }, 500);

    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Authorization': `Basic ${btoa(`${keyId}:${keySecret}`)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: amountRupees * 100,
        currency: 'INR',
        receipt: `cp_${Date.now()}`,
        notes: {
          kind: 'custom',
          user_id: userData.user.id,
          customer_name: name.slice(0, 250),
          customer_address: address.slice(0, 250),
          customer_mobile: mobile,
          customer_email: email.slice(0, 250),
        },
      }),
    });

    if (!rzpRes.ok) {
      console.error('Razorpay order error:', await rzpRes.text());
      return json({ error: 'Could not create payment order' }, 500);
    }

    const order = await rzpRes.json();
    return json({
      orderId: order.id,
      amount: order.amount, // paise, as Razorpay Checkout expects
      keyId,
      prefill: { name, email: email || undefined, contact: mobile },
    });
  } catch (err) {
    console.error('create-custom-payment-order error:', err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
