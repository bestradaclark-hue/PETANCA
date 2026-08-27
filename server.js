// Backend de pagos de PÉTANCA+ — versión para Render (servidor Express normal,
// en vez de funciones serverless de Vercel). Hace exactamente lo mismo:
// arma cobros reales con Stripe Connect para que cada organizador de torneo
// reciba su propio dinero directo, sin que la llave secreta de Stripe viva
// nunca dentro de la app — solo aquí, como variable de entorno.
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    const err = new Error(
      'STRIPE_SECRET_KEY no está configurada todavía. En Render: Environment → Add Environment Variable → STRIPE_SECRET_KEY (sk_test_... para pruebas).'
    );
    err.status = 503;
    throw err;
  }
  const Stripe = require('stripe');
  return new Stripe(key, { apiVersion: '2024-06-20' });
}

function sendError(res, status, err) {
  res.status(err.status || status || 500).json({ error: err.message || 'Error inesperado' });
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, stripeConfigured: !!process.env.STRIPE_SECRET_KEY });
});

// Arranca (o retoma) el onboarding de Stripe Connect de un organizador —
// crea su cuenta Express si no tiene una y regresa el link al que la app lo manda.
app.post('/api/connect-onboard', async (req, res) => {
  try {
    const stripe = getStripe();
    const { organizerId, nombre, correo, accountId, returnUrl, refreshUrl } = req.body || {};
    if (!organizerId || !returnUrl || !refreshUrl) {
      return sendError(res, 400, new Error('Faltan organizerId, returnUrl o refreshUrl'));
    }

    let account;
    if (accountId) {
      account = await stripe.accounts.retrieve(accountId);
    } else {
      account = await stripe.accounts.create({
        type: 'express',
        email: correo || undefined,
        business_type: 'individual',
        metadata: { organizerId, nombre: nombre || '', app: 'petanca-plus' },
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
      });
    }

    const link = await stripe.accountLinks.create({
      account: account.id,
      refresh_url: refreshUrl,
      return_url: returnUrl,
      type: 'account_onboarding',
    });

    res.json({ accountId: account.id, url: link.url });
  } catch (err) {
    sendError(res, 500, err);
  }
});

// ¿Ya puede cobrar este organizador? (terminó su onboarding con Stripe)
app.get('/api/connect-status', async (req, res) => {
  try {
    const stripe = getStripe();
    const { accountId } = req.query || {};
    if (!accountId) return sendError(res, 400, new Error('Falta accountId'));
    const account = await stripe.accounts.retrieve(accountId);
    res.json({
      accountId: account.id,
      chargesEnabled: !!account.charges_enabled,
      detailsSubmitted: !!account.details_submitted,
      payoutsEnabled: !!account.payouts_enabled,
    });
  } catch (err) {
    sendError(res, 500, err);
  }
});

// Crea el cobro real de una inscripción — tarjeta / Apple Pay / Google Pay,
// el dinero se transfiere directo a la cuenta conectada del organizador.
app.post('/api/checkout-create', async (req, res) => {
  try {
    const stripe = getStripe();
    const {
      torneoId,
      torneoNombre,
      organizerAccountId,
      amountMXN,
      jugadorNombre,
      correo,
      applicationFeePercent,
      successUrl,
      cancelUrl,
    } = req.body || {};

    if (!torneoId || !organizerAccountId || !amountMXN || !successUrl || !cancelUrl) {
      return sendError(
        res,
        400,
        new Error('Faltan torneoId, organizerAccountId, amountMXN, successUrl o cancelUrl')
      );
    }

    const amountCents = Math.round(Number(amountMXN) * 100);
    const feeCents = applicationFeePercent
      ? Math.round(amountCents * (Number(applicationFeePercent) / 100))
      : 0;

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      customer_email: correo || undefined,
      line_items: [
        {
          price_data: {
            currency: 'mxn',
            product_data: {
              name: `Inscripción - ${torneoNombre || 'Torneo PÉTANCA+'}`,
              description: jugadorNombre ? `Jugador: ${jugadorNombre}` : undefined,
            },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
      ],
      payment_intent_data: {
        transfer_data: { destination: organizerAccountId },
        ...(feeCents > 0 ? { application_fee_amount: feeCents } : {}),
        metadata: { torneoId, jugadorNombre: jugadorNombre || '' },
      },
      metadata: { torneoId, jugadorNombre: jugadorNombre || '' },
      success_url: successUrl,
      cancel_url: cancelUrl,
    });

    res.json({ sessionId: session.id, url: session.url });
  } catch (err) {
    sendError(res, 500, err);
  }
});

// Confirma si un pago realmente se completó antes de marcar la inscripción como pagada.
app.get('/api/checkout-status', async (req, res) => {
  try {
    const stripe = getStripe();
    const { sessionId } = req.query || {};
    if (!sessionId) return sendError(res, 400, new Error('Falta sessionId'));
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    res.json({
      paid: session.payment_status === 'paid',
      status: session.payment_status,
      torneoId: session.metadata && session.metadata.torneoId,
      amountTotal: session.amount_total,
    });
  } catch (err) {
    sendError(res, 500, err);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`PÉTANCA+ pay backend escuchando en puerto ${PORT}`));
