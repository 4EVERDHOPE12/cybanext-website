const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');

process.env.USD_GHS_RATE = '11.55';
process.env.QUALIFICATION_TOKEN_SECRET =
  'test-only-qualification-token-secret-with-more-than-32-characters';
process.env.PAYSTACK_SECRET_KEY = ['sk', 'test', 'unit_test_key'].join('_');

const https = require('node:https');
const {
  REGULAR_TRACKS,
  getPaymentPrice
} = require('../lib/payment-prices');
const {
  createQualificationToken,
  verifyQualificationToken
} = require('../lib/qualification-token');
const {
  getPaystackSecretKeyMode
} = require('../lib/paystack-secret-key');
const initializePayment = require('../api/initialize-payment');
const initializeDigitalForensicsPayment =
  require('../api/initialize-digital-forensics-payment');
const verifyPayment = require('../api/verify-payment');
const vercelConfig = require('../vercel.json');
const digitalForensicsDatabase =
  require('../lib/digital-forensics-database');
const digitalForensicsStore =
  require('../lib/digital-forensics-store');
const applicantPaymentReceipts =
  require('../lib/applicant-payment-receipts');

function createApplicantToken(
  track = 'incident_response',
  { name = 'Test Applicant', email = 'applicant@example.com', phone = '+233201234567' } = {}
) {
  return createQualificationToken({
    name,
    email,
    phone,
    track
  });
}

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

function withFakeDigitalForensicsDatabase(t) {
  const originalQuery = digitalForensicsDatabase.query;
  const originalTransaction = digitalForensicsDatabase.transaction;
  const originalEnsureReceipt =
    applicantPaymentReceipts.ensureReceiptForRegistration;
  const receiptCalls = [];
  const registrations = new Map();
  const applicants = new Map();
  const attempts = new Map();
  const notifications = new Map();
  const smsNotifications = new Map();
  const smsConsents = new Map();
  const statements = [];
  const transactionCalls = [];
  function queueSms(registration, registrationId, reference, track) {
    const consent = smsConsents.get(registrationId);
    if (
      !registration ||
      registration.status !== 'payment_verified' ||
      !consent ||
      consent.phoneSnapshot !== registration.phone ||
      !/^\+233[0-9]{9}$/.test(registration.phone || '')
    ) {
      return;
    }

    const eventKey = `sms:payment-success:${
      track === 'Digital Forensics' ? 'digital-forensics' : 'regular-track'
    }:${registrationId}:${reference}`;
    if (smsNotifications.has(eventKey)) return;
    smsNotifications.set(eventKey, {
      eventKey,
      eventType: 'sms_payment_success',
      registrationId,
      phoneSnapshot: registration.phone,
      templateData: { track }
    });
  }

  const fake = {
    failure: null,
    async query(strings, ...values) {
      const statement = strings.join(' ');
      statements.push(statement);
      if (
        this.failure &&
        (!this.failure.statementIncludes ||
          statement.includes(this.failure.statementIncludes))
      ) {
        throw this.failure.error || this.failure;
      }

      if (statement.includes('INSERT INTO sms_notification_outbox')) {
        let registration;
        let registrationId;
        let reference;
        let transactionId;
        let track;

        if (statement.includes('FROM digital_forensics_registrations AS registration')) {
          [registrationId, reference, transactionId] = values;
          registration = registrations.get(registrationId);
          track = 'Digital Forensics';
          if (
            !registration ||
            registration.status !== 'payment_verified' ||
            registration.paymentReference !== reference ||
            String(registration.verifiedTransactionId) !== String(transactionId)
          ) {
            return [];
          }
        } else {
          [reference, transactionId] = values;
          const attempt = attempts.get(reference);
          registration = attempt && applicants.get(attempt.registrationId);
          registrationId = registration && registration.id;
          track = registration && registration.track;
          if (
            !attempt ||
            !registration ||
            attempt.status !== 'payment_verified' ||
            registration.status !== 'payment_verified' ||
            String(attempt.verifiedTransactionId) !== String(transactionId)
          ) {
            return [];
          }
        }

        const before = smsNotifications.size;
        queueSms(registration, registrationId, reference, track);
        return smsNotifications.size > before
          ? [{ eventKey: [...smsNotifications.keys()].at(-1) }]
          : [];
      }

      if (statement.includes('INSERT INTO regular_track_applicants')) {
        const [
          id,
          fullName,
          email,
          phone,
          track,
          ,
          smsConsent
        ] = values;
        const timestamp = new Date().toISOString();
        const row = {
          id,
          fullName,
          email,
          phone,
          track,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp
        };
        applicants.set(id, row);
        notifications.set(`regular-track-registration:${id}`, {
          eventKey: `regular-track-registration:${id}`,
          eventType: 'regular_track_registration_confirmation',
          registrationId: id,
          recipientEmail: email,
          templateData: { fullName, track }
        });
        if (smsConsent === true) {
          smsConsents.set(id, {
            registrationId: id,
            phoneSnapshot: phone,
            source: 'regular_track_registration'
          });
        }
        return [{ ...row }];
      }

      if (statement.includes('INSERT INTO digital_forensics_registrations')) {
        const [
          id,
          fullName,
          email,
          phone,
          expectedAmount
        ] = values;
        const timestamp = new Date().toISOString();
        const row = {
          id,
          fullName,
          email,
          phone,
          course: 'digital_forensics',
          status: 'pending',
          pricingOption: null,
          expectedAmount,
          expectedCurrency: 'GHS',
          paymentReference: null,
          verifiedTransactionId: null,
          paymentVerificationTimestamp: null,
          emailNotificationStatus: 'pending',
          smsNotificationStatus: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp
        };
        registrations.set(id, row);
        const smsConsent = values[6] === true;
        if (smsConsent) {
          smsConsents.set(id, {
            registrationId: id,
            phoneSnapshot: phone,
            source: 'digital_forensics_standalone'
          });
        }
        return [{ ...row }];
      }

      if (
        statement.includes('INSERT INTO regular_track_payment_attempts') &&
        statement.includes('WITH applicant AS MATERIALIZED')
      ) {
        const [
          registrationId,
          reference,
          referenceAmount,
          expectedAmount,
          expectedCurrency
        ] = values;
        const applicant = applicants.get(registrationId);
        const hasActiveAttempt = [...attempts.values()].some(
          (attempt) =>
            attempt.registrationId === registrationId &&
            ['initializing', 'payment_initiated'].includes(attempt.status)
        );
        if (!applicant || applicant.status !== 'pending' || hasActiveAttempt) {
          return [];
        }

        const timestamp = new Date().toISOString();
        const attempt = {
          reference,
          registrationId,
          referenceAmount,
          referenceCurrency: 'USD',
          expectedAmount,
          expectedCurrency,
          status: 'initializing',
          verifiedTransactionId: null,
          paymentVerificationTimestamp: null,
          createdAt: timestamp,
          updatedAt: timestamp
        };
        attempts.set(reference, attempt);
        applicant.status = 'payment_initiated';
        applicant.updatedAt = timestamp;
        return [{ ...attempt }];
      }

      if (
        statement.includes('UPDATE regular_track_payment_attempts') &&
        !statement.includes('INSERT INTO email_notification_outbox')
      ) {
        const status = values.find((value) =>
          ['payment_initiated', 'initialization_failed'].includes(value)
        );
        const reference = values.find((value) => attempts.has(value));
        const attempt = attempts.get(reference);
        if (!attempt || !status || attempt.status !== 'initializing') {
          return [];
        }
        attempt.status = status;
        attempt.updatedAt = new Date().toISOString();
        if (status === 'initialization_failed') {
          const applicant = applicants.get(attempt.registrationId);
          if (applicant && applicant.status !== 'payment_verified') {
            applicant.status = 'pending';
            applicant.updatedAt = attempt.updatedAt;
          }
          return [{ registrationId: attempt.registrationId }];
        }
        return [{
          reference: attempt.reference,
          registrationId: attempt.registrationId
        }];
      }

      if (
        statement.includes('UPDATE regular_track_payment_attempts') &&
        statement.includes('INSERT INTO email_notification_outbox')
      ) {
        const reference = values.find((value) => attempts.has(value));
        const attempt = attempts.get(reference);
        const applicant = attempt && applicants.get(attempt.registrationId);
        if (!attempt || !applicant) {
          return [];
        }

        if (statement.includes("SET status = 'failed'")) {
          if (
            !['initializing', 'payment_initiated'].includes(attempt.status) ||
            applicant.status === 'payment_verified'
          ) {
            return [];
          }
          attempt.status = 'failed';
          applicant.status = 'pending';
          attempt.updatedAt = new Date().toISOString();
          applicant.updatedAt = attempt.updatedAt;
          const eventKey =
            `regular-track-payment-failure:${applicant.id}:${reference}`;
          notifications.set(eventKey, {
            eventKey,
            eventType: 'regular_track_payment_failure',
            registrationId: applicant.id,
            recipientEmail: applicant.email,
            templateData: {
              fullName: applicant.fullName,
              track: applicant.track
            }
          });
          return [{ registrationId: applicant.id }];
        }

        if (
          !['initializing', 'payment_initiated'].includes(attempt.status) ||
          applicant.status === 'payment_verified'
        ) {
          return [];
        }
        const transactionId = values.find(
          (value) => value !== reference && value !== undefined
        );
        attempt.status = 'payment_verified';
        attempt.verifiedTransactionId = transactionId;
        attempt.paymentVerificationTimestamp = new Date().toISOString();
        attempt.updatedAt = attempt.paymentVerificationTimestamp;
        applicant.status = 'payment_verified';
        applicant.updatedAt = attempt.updatedAt;
        const eventKey =
          `regular-track-payment-success:${applicant.id}:${reference}`;
        notifications.set(eventKey, {
          eventKey,
          eventType: 'regular_track_payment_success',
          registrationId: applicant.id,
          recipientEmail: applicant.email,
          templateData: {
            fullName: applicant.fullName,
            track: applicant.track
          }
        });
        queueSms(applicant, applicant.id, reference, applicant.track);
        return [{
          reference,
          registrationId: applicant.id
        }];
      }

      if (statement.includes('FROM regular_track_payment_attempts AS payment')) {
        const attempt = attempts.get(values[0]);
        const applicant = attempt && applicants.get(attempt.registrationId);
        if (!attempt || !applicant) {
          return [];
        }
        return [{
          ...attempt,
          email: applicant.email,
          track: applicant.track,
          applicantStatus: applicant.status
        }];
      }

      if (statement.includes('FROM regular_track_applicants')) {
        const row = applicants.get(values[0]);
        return row ? [{ ...row }] : [];
      }

      if (
        statement.includes('WITH updated AS') &&
        statement.includes('INSERT INTO email_notification_outbox')
      ) {
        const [
          statusForSet,
          statusForTransaction,
          transactionId,
          statusForTimestamp,
          paymentVerificationTimestamp,
          id,
          reference,
          eventKeyPrefix,
          eventReference,
          eventType
        ] = values;
        const row = registrations.get(id);
        if (
          !row ||
          row.status !== 'payment_initiated' ||
          row.paymentReference !== reference ||
          eventReference !== reference ||
          statusForSet !== statusForTransaction ||
          statusForTransaction !== statusForTimestamp ||
          !['payment_verified', 'payment_failed'].includes(statusForSet)
        ) {
          return [];
        }

        if (statusForSet === 'payment_verified') {
          row.verifiedTransactionId = transactionId;
          row.paymentVerificationTimestamp = paymentVerificationTimestamp;
        }
        row.status = statusForSet;
        row.updatedAt = new Date().toISOString();

        const eventKey = `${eventKeyPrefix}:${id}:${reference}`;
        if (!notifications.has(eventKey)) {
          notifications.set(eventKey, {
            eventKey,
            eventType,
            registrationId: id,
            recipientEmail: row.email,
            templateData: {
              fullName: row.fullName,
              track: 'Digital Forensics'
            }
          });
        }
        if (statusForSet === 'payment_verified') {
          queueSms(row, id, reference, 'Digital Forensics');
        }

        return [{ ...row }];
      }

      if (statement.includes('UPDATE digital_forensics_registrations')) {
        const [serializedPatch, id, noStatusCondition, expectedStatus,
          noReferenceCondition, expectedPaymentReference] = values;
        const row = registrations.get(id);
        if (
          !row ||
          (!noStatusCondition && row.status !== expectedStatus) ||
          (!noReferenceCondition &&
            row.paymentReference !== expectedPaymentReference)
        ) {
          return [];
        }

        const patch = JSON.parse(serializedPatch);
        if (
          Object.hasOwn(patch, 'paymentReference') &&
          patch.paymentReference !== null &&
          [...registrations.values()].some(
            (other) =>
              other.id !== id &&
              other.paymentReference === patch.paymentReference
          )
        ) {
          throw Object.assign(new Error('unique constraint violation'), {
            code: '23505'
          });
        }

        Object.assign(row, patch, { updatedAt: new Date().toISOString() });
        return [{ ...row }];
      }

      if (statement.includes('FROM digital_forensics_registrations')) {
        const row = registrations.get(values[0]);
        return row ? [{ ...row }] : [];
      }

      throw new Error('Unexpected database statement in test mock.');
    },
    async transaction(buildQueries) {
      const queries = buildQueries((strings, ...values) => ({ strings, values }));
      transactionCalls.push(queries.map((query) => query.strings.join(' ')));
      const maps = [
        registrations,
        applicants,
        attempts,
        notifications,
        smsNotifications,
        smsConsents
      ];
      const snapshots = maps.map((map) =>
        new Map([...map].map(([key, value]) => [key, { ...value }]))
      );
      try {
        const results = [];
        for (const query of queries) {
          results.push(await fake.query(query.strings, ...query.values));
        }
        return results;
      } catch (error) {
        maps.forEach((map, index) => {
          map.clear();
          for (const [key, value] of snapshots[index]) map.set(key, value);
        });
        throw error;
      }
    }
  };

  digitalForensicsDatabase.query = fake.query.bind(fake);
  digitalForensicsDatabase.transaction = fake.transaction.bind(fake);
  const setReceiptGenerator = (generator) => {
    applicantPaymentReceipts.ensureReceiptForRegistration = async (id) => {
      receiptCalls.push(id);
      return generator(id);
    };
  };
  setReceiptGenerator(async () => ({ generationStatus: 'ready' }));
  t.after(() => {
    digitalForensicsDatabase.query = originalQuery;
    digitalForensicsDatabase.transaction = originalTransaction;
    applicantPaymentReceipts.ensureReceiptForRegistration = originalEnsureReceipt;
  });

  return {
    fake,
    notifications,
    smsNotifications,
    registrations,
    applicants,
    attempts,
    smsConsents,
    statements,
    transactionCalls,
    receiptCalls,
    setReceiptGenerator
  };
}

async function createAwaitingDigitalForensicsRegistration(
  email,
  reference,
  smsConsent = false
) {
  const registration = await digitalForensicsStore.createRegistration({
    fullName: 'Payment Applicant',
    email,
    phone: '+233201234567',
    smsConsent
  });
  const updated = await digitalForensicsStore.updateRegistration(
    registration.id,
    {
      status: 'payment_initiated',
      paymentReference: reference,
      pricingOption: 'GHS'
    },
    { expectedStatus: 'pending', expectedPaymentReference: null }
  );
  assert.ok(updated);
  return updated;
}

async function createAwaitingRegularPayment(
  email,
  reference,
  track = 'incident_response',
  smsConsent = false
) {
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email,
    phone: '+233201234567',
    track,
    smsConsent
  });
  const attempt = await regularStore.createPaymentAttempt({
    reference,
    registrationId: applicant.id,
    referenceAmount: 30,
    expectedAmount: 34650,
    expectedCurrency: 'GHS'
  });
  assert.ok(attempt);
  assert.ok(
    await regularStore.updatePaymentAttemptStatus(reference, 'payment_initiated')
  );
  return { applicant, attempt };
}

function stubPaystackRequest(t, responseData, statusCode = 200) {
  const originalRequest = https.request;
  let requestOptions;
  let requestBody = '';

  https.request = (options, callback) => {
    requestOptions = options;
    const request = new EventEmitter();
    request.write = (chunk) => {
      requestBody += chunk;
    };
    request.setTimeout = () => {};
    request.destroy = (error) => request.emit('error', error);
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = statusCode;
      callback(response);
      process.nextTick(() => {
        if (responseData instanceof Error) {
          request.emit('error', responseData);
          return;
        }
        const result = typeof responseData === 'function'
          ? responseData(JSON.parse(requestBody))
          : responseData;
        response.emit('data', Buffer.from(JSON.stringify(result)));
        response.emit('end');
      });
    };
    return request;
  };

  t.after(() => {
    https.request = originalRequest;
  });

  return {
    get options() {
      return requestOptions;
    },
    get body() {
      return requestBody ? JSON.parse(requestBody) : null;
    }
  };
}

function stubPaystackSequence(t, responses) {
  const originalRequest = https.request;
  const calls = [];

  https.request = (options, callback) => {
    let requestBody = '';
    const request = new EventEmitter();
    request.write = (chunk) => {
      requestBody += chunk;
    };
    request.setTimeout = () => {};
    request.destroy = (error) => request.emit('error', error);
    request.end = () => {
      const call = {
        options,
        body: requestBody ? JSON.parse(requestBody) : null
      };
      calls.push(call);
      const scripted = responses[calls.length - 1];
      const response = new EventEmitter();
      const scriptedResult = typeof scripted === 'function'
        ? scripted(call)
        : scripted;
      response.statusCode = scriptedResult.statusCode || 200;
      callback(response);
      process.nextTick(() => {
        if (scriptedResult.error) {
          request.emit('error', scriptedResult.error);
          return;
        }
        response.emit(
          'data',
          Buffer.from(JSON.stringify(scriptedResult.response))
        );
        response.emit('end');
      });
    };
    return request;
  };

  t.after(() => {
    https.request = originalRequest;
  });

  return { calls };
}

function existingUsdAttemptResponse(registration, status = 'failed') {
  const amount = Math.round(Number(registration.expectedAmount) * 100);
  return {
    response: {
      status: true,
      data: {
        status,
        reference: registration.paymentReference,
        currency: registration.expectedCurrency,
        amount,
        customer: { email: registration.email },
        metadata: {
          track: 'digital_forensics',
          registration_id: registration.id,
          pricing_option: 'USD_REFERENCE',
          reference_currency: 'USD',
          reference_amount: 120,
          exchange_rate: 11.55,
          charge_currency: 'GHS',
          charge_amount_ghs: 1386,
          paystack_amount: amount
        }
      }
    }
  };
}

function stubPaystackError(t, error = new Error('Paystack unavailable.')) {
  const originalRequest = https.request;
  https.request = () => {
    const request = new EventEmitter();
    request.write = () => {};
    request.setTimeout = () => {};
    request.destroy = (requestError) => request.emit('error', requestError);
    request.end = () => process.nextTick(() => request.emit('error', error));
    return request;
  };
  t.after(() => {
    https.request = originalRequest;
  });
}

function stubPaystackTimeout(t) {
  const originalRequest = https.request;
  https.request = () => {
    const request = new EventEmitter();
    let timeoutHandler;
    request.write = () => {};
    request.setTimeout = (delay, callback) => {
      timeoutHandler = callback;
    };
    request.destroy = (error) => request.emit('error', error);
    request.end = () => process.nextTick(() => timeoutHandler());
    return request;
  };
  t.after(() => {
    https.request = originalRequest;
  });
}

test('Digital Forensics registration records can be created, found, and updated', async (t) => {
  const { smsConsents } = withFakeDigitalForensicsDatabase(t);
  const registration = await digitalForensicsStore.createRegistration({
    fullName: 'Database Applicant',
    email: 'APPLICANT@example.com',
    phone: ' +233201234567 ',
    smsConsent: true
  });

  assert.equal(registration.email, 'applicant@example.com');
  assert.equal(registration.phone, '+233201234567');
  assert.equal(registration.status, 'pending');
  assert.deepEqual(smsConsents.get(registration.id), {
    registrationId: registration.id,
    phoneSnapshot: '+233201234567',
    source: 'digital_forensics_standalone'
  });
  assert.equal(registration.course, 'digital_forensics');
  assert.equal(registration.expectedAmount, 1500);
  await assert.rejects(
    digitalForensicsStore.createRegistration({
      fullName: 'No Phone Applicant',
      email: 'nophone@example.com',
      phone: '',
      smsConsent: true
    }),
    /valid Ghanaian phone number/
  );
  assert.deepEqual(
    await digitalForensicsStore.findRegistration(registration.id),
    registration
  );

  const updated = await digitalForensicsStore.updateRegistration(
    registration.id,
    {
      status: 'payment_initiated',
      paymentReference: 'DF-123456-ABCDEF',
      pricingOption: 'GHS'
    },
    { expectedStatus: 'pending', expectedPaymentReference: null }
  );
  assert.equal(updated.status, 'payment_initiated');
  assert.equal(updated.paymentReference, 'DF-123456-ABCDEF');
  assert.equal(await digitalForensicsStore.findRegistration('DF-MISSING'), null);
});

test('Digital Forensics database failures are propagated instead of appearing empty', async (t) => {
  const { fake } = withFakeDigitalForensicsDatabase(t);
  fake.failure = Object.assign(new Error('database unavailable'), {
    code: 'ECONNREFUSED'
  });

  await assert.rejects(
    digitalForensicsStore.findRegistration('DF-123456'),
    { code: 'ECONNREFUSED' }
  );
});

test('Digital Forensics initialization returns an error when registration storage fails', async (t) => {
  const { fake, attempts } = withFakeDigitalForensicsDatabase(t);
  fake.failure = Object.assign(new Error('database unavailable'), {
    code: 'ECONNREFUSED'
  });
  const paystack = stubPaystackRequest(t, {
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      reference: 'DF-UNUSED'
    }
  });
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: { registrationId: 'DF-123456', pricingOption: 'GHS' }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(paystack.options, undefined);
});

test('Digital Forensics conditional updates are atomic and payment references are unique', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const first = await digitalForensicsStore.createRegistration({
    fullName: 'First Applicant',
    email: 'first@example.com'
  });
  const second = await digitalForensicsStore.createRegistration({
    fullName: 'Second Applicant',
    email: 'second@example.com'
  });

  const attempts = await Promise.all([
    digitalForensicsStore.updateRegistration(
      first.id,
      { status: 'payment_initiated', paymentReference: 'DF-UNIQUE-123' },
      { expectedStatus: 'pending', expectedPaymentReference: null }
    ),
    digitalForensicsStore.updateRegistration(
      first.id,
      { status: 'payment_initiated', paymentReference: 'DF-OTHER-456' },
      { expectedStatus: 'pending', expectedPaymentReference: null }
    )
  ]);
  assert.equal(attempts.filter(Boolean).length, 1);

  const winningReference =
    attempts.find(Boolean).paymentReference;
  await assert.rejects(
    digitalForensicsStore.updateRegistration(second.id, {
      paymentReference: winningReference
    }),
    { code: '23505' }
  );
});

test('central prices use GHS pesewas and both payment channels', () => {
  for (const track of REGULAR_TRACKS) {
    const price = getPaymentPrice(track);
    assert.equal(price.referenceAmount, 30);
    assert.equal(price.referenceCurrency, 'USD');
    assert.equal(price.chargeAmountGhs, 346.5);
    assert.equal(price.paystackAmount, 34650);
    assert.equal(price.paystackCurrency, 'GHS');
    assert.deepEqual(price.channels, ['card', 'mobile_money']);
  }

  const local = getPaymentPrice('digital_forensics', 'GHS');
  assert.equal(local.referenceAmount, 1500);
  assert.equal(local.chargeAmountGhs, 1500);
  assert.equal(local.paystackAmount, 150000);
  assert.equal(local.paystackCurrency, 'GHS');
  assert.deepEqual(local.channels, ['card', 'mobile_money']);

  const international =
    getPaymentPrice('digital_forensics', 'USD_REFERENCE');
  assert.equal(international.referenceAmount, 150);
  assert.equal(international.referenceCurrency, 'USD');
  assert.equal(international.chargeAmountGhs, 1732.5);
  assert.equal(international.paystackAmount, 173250);
  assert.equal(international.paystackCurrency, 'GHS');
  assert.equal(international.exchangeRate, 11.55);
});

test('price lookup rejects unknown tracks and prototype properties', () => {
  assert.equal(getPaymentPrice('unknown_track'), null);
  assert.equal(getPaymentPrice('toString'), null);
  assert.equal(getPaymentPrice('digital_forensics', 'toString'), null);
});

test('legacy pricing URL rewrites to the initializer and preserves its response', () => {
  const rewrite = vercelConfig.rewrites.find(
    (route) => route.source === '/api/payment-prices'
  );
  assert.deepEqual(rewrite, {
    source: '/api/payment-prices',
    destination: '/api/initialize-payment?operation=prices'
  });

  const destination = new URL(
    rewrite.destination,
    'https://cybanext.test'
  );
  const response = createResponse();
  initializePayment({
    method: 'GET',
    url: `${destination.pathname}${destination.search}`,
    query: Object.fromEntries(destination.searchParams)
  }, response);

  const regularPrice = getPaymentPrice('incident_response');
  const localPrice = getPaymentPrice('digital_forensics', 'GHS');
  const internationalPrice =
    getPaymentPrice('digital_forensics', 'USD_REFERENCE');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    regular: {
      referenceAmount: regularPrice.referenceAmount,
      referenceCurrency: regularPrice.referenceCurrency,
      chargeAmountGhs: regularPrice.chargeAmountGhs,
      paystackCurrency: regularPrice.paystackCurrency
    },
    digitalForensics: {
      GHS: {
        referenceAmount: localPrice.referenceAmount,
        referenceCurrency: localPrice.referenceCurrency,
        chargeAmountGhs: localPrice.chargeAmountGhs,
        paystackCurrency: localPrice.paystackCurrency
      },
      USD_REFERENCE: {
        referenceAmount: internationalPrice.referenceAmount,
        referenceCurrency: internationalPrice.referenceCurrency,
        chargeAmountGhs: internationalPrice.chargeAmountGhs,
        paystackCurrency: internationalPrice.paystackCurrency,
        exchangeRate: internationalPrice.exchangeRate
      }
    }
  });
});

test('legacy pricing rewrite rejects unsupported methods', () => {
  const rewrite = vercelConfig.rewrites.find(
    (route) => route.source === '/api/payment-prices'
  );
  const query = Object.fromEntries(
    new URL(rewrite.destination, 'https://cybanext.test').searchParams
  );

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const response = createResponse();
    initializePayment({ method, query }, response);
    assert.equal(response.statusCode, 405);
    assert.deepEqual(response.body, { error: 'Method not allowed.' });
  }

  const initializeGetResponse = createResponse();
  initializePayment({ method: 'GET', query: {} }, initializeGetResponse);
  assert.equal(initializeGetResponse.statusCode, 405);
});

test('public pricing remains shared while checkout requests a registration-specific quote', () => {
  const homepageScript = fs.readFileSync(
    require.resolve('../script.js'),
    'utf8'
  );
  const checkoutScript = fs.readFileSync(
    require.resolve('../payment/digital-forensics-payment.js'),
    'utf8'
  );

  assert.match(homepageScript, /fetch\(['"]\/api\/payment-prices['"]\)/);
  assert.match(
    checkoutScript,
    /fetch\(['"]\/api\/initialize-digital-forensics-payment['"]/
  );
  assert.match(checkoutScript, /operation:\s*'quote'/);
  assert.doesNotMatch(checkoutScript, /fetch\(['"]\/api\/payment-prices['"]\)/);
});

test('qualification tokens are signed, applicant-bound, and tamper evident', () => {
  const token = createApplicantToken();
  const claims = verifyQualificationToken(token);

  assert.equal(claims.email, 'applicant@example.com');
  assert.equal(claims.track, 'incident_response');
  assert.equal(claims.qualified, true);
  assert.equal(verifyQualificationToken(`${token}x`), null);
  assert.equal(verifyQualificationToken('not-a-token'), null);
});

test('qualification tokens can use the configured Paystack TEST key as a fallback', () => {
  const configuredTokenSecret = process.env.QUALIFICATION_TOKEN_SECRET;
  const configuredPaystackSecret = process.env.PAYSTACK_SECRET_KEY;
  delete process.env.QUALIFICATION_TOKEN_SECRET;

  try {
    const token = createApplicantToken();
    assert.equal(
      verifyQualificationToken(token).email,
      'applicant@example.com'
    );
  } finally {
    process.env.QUALIFICATION_TOKEN_SECRET = configuredTokenSecret;
    process.env.PAYSTACK_SECRET_KEY = configuredPaystackSecret;
  }
});

test('qualification tokens require a separate secret when using a Paystack LIVE key', () => {
  const configuredTokenSecret = process.env.QUALIFICATION_TOKEN_SECRET;
  const configuredPaystackSecret = process.env.PAYSTACK_SECRET_KEY;
  delete process.env.QUALIFICATION_TOKEN_SECRET;
  process.env.PAYSTACK_SECRET_KEY = ['sk', 'live', 'unit_test_key'].join('_');

  try {
    assert.throws(
      () => createApplicantToken(),
      /Set QUALIFICATION_TOKEN_SECRET/
    );
  } finally {
    process.env.QUALIFICATION_TOKEN_SECRET = configuredTokenSecret;
    process.env.PAYSTACK_SECRET_KEY = configuredPaystackSecret;
  }
});

test('regular payment initialization ignores client price and currency', async (t) => {
  const { applicants } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  const configuredKey = process.env.PAYSTACK_SECRET_KEY;
  const liveKey = ['sk', 'live', 'unit_test_key'].join('_');
  process.env.PAYSTACK_SECRET_KEY = liveKey;

  try {
    await initializePayment({
      method: 'POST',
      body: {
        email: 'applicant@example.com',
        track: 'incident_response',
        registrationId: applicant.id,
        qualificationToken: createApplicantToken(),
        amount: 1,
        currency: 'USD',
        price: 1
      }
    }, response);
  } finally {
    process.env.PAYSTACK_SECRET_KEY = configuredKey;
  }

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.options.headers.Authorization, `Bearer ${liveKey}`);
  assert.equal(paystack.body.amount, 34650);
  assert.equal(paystack.body.currency, 'GHS');
  assert.deepEqual(paystack.body.channels, ['card', 'mobile_money']);
  assert.equal(paystack.body.metadata.track, 'incident_response');
  assert.equal(Object.hasOwn(response.body, 'amount'), false);
  assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
});

test('payment initialization rejects absent or mismatched qualification', async () => {
  const noTokenResponse = createResponse();
  await initializePayment({
    method: 'POST',
    body: { track: 'incident_response' }
  }, noTokenResponse);
  assert.equal(noTokenResponse.statusCode, 403);

  const mismatchedResponse = createResponse();
  await initializePayment({
    method: 'POST',
    body: {
      track: 'digital_forensics',
      qualificationToken: createApplicantToken('incident_response')
    }
  }, mismatchedResponse);
  assert.equal(mismatchedResponse.statusCode, 403);
});

test('Paystack secret-key mode accepts only valid TEST and LIVE formats', () => {
  assert.equal(
    getPaystackSecretKeyMode(['sk', 'test', 'unit_test_key'].join('_')),
    'test'
  );
  assert.equal(
    getPaystackSecretKeyMode(['sk', 'live', 'unit_test_key'].join('_')),
    'live'
  );

  for (const secretKey of [
    undefined,
    null,
    '',
    'sk_test_',
    'sk_live_',
    'pk_test_unit_test_key',
    'sk_staging_unit_test_key',
    ' sk_live_unit_test_key',
    'sk_live_unit_test_key ',
    'sk_live_unit_test_key\n'
  ]) {
    assert.equal(getPaystackSecretKeyMode(secretKey), null);
  }
});

test('payment handlers accept TEST and LIVE keys and fail closed for invalid configuration', async (t) => {
  const configuredKey = process.env.PAYSTACK_SECRET_KEY;
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  try {
    for (const mode of ['test', 'live']) {
      process.env.PAYSTACK_SECRET_KEY =
        ['sk', mode, 'unit_test_key'].join('_');

      const regularResponse = createResponse();
      await initializePayment({
        method: 'POST',
        body: {}
      }, regularResponse);
      assert.equal(regularResponse.statusCode, 403);

      const digitalForensicsResponse = createResponse();
      await initializeDigitalForensicsPayment({
        method: 'POST',
        body: {}
      }, digitalForensicsResponse);
      assert.equal(digitalForensicsResponse.statusCode, 400);

      const verificationResponse = createResponse();
      await verifyPayment({
        method: 'POST',
        body: {}
      }, verificationResponse);
      assert.equal(verificationResponse.statusCode, 400);
    }

    for (const secretKey of [
      undefined,
      '',
      'sk_test_',
      'sk_live_',
      'pk_live_unit_test_key',
      'sk_staging_unit_test_key'
    ]) {
      if (secretKey === undefined) {
        delete process.env.PAYSTACK_SECRET_KEY;
      } else {
        process.env.PAYSTACK_SECRET_KEY = secretKey;
      }

      for (const handler of [
        initializePayment,
        initializeDigitalForensicsPayment,
        verifyPayment
      ]) {
        const response = createResponse();
        await handler({ method: 'POST', body: {} }, response);
        assert.equal(response.statusCode, 500);
      }
    }
  } finally {
    process.env.PAYSTACK_SECRET_KEY = configuredKey;
  }
});

test('Digital Forensics endpoint selects local or reference price server-side', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567'
  });

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      email: 'applicant@example.com',
      registrationId: registration.id,
      pricingOption: 'USD_REFERENCE'
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.body.amount, 173250);
  assert.equal(paystack.body.currency, 'GHS');
  assert.deepEqual(paystack.body.channels, ['card', 'mobile_money']);
  assert.equal(paystack.body.metadata.pricing_option, 'USD_REFERENCE');
  assert.equal(paystack.body.metadata.reference_amount, 150);
  assert.equal(paystack.body.metadata.charge_amount_ghs, 1732.5);
  assert.equal(registrations.get(registration.id).expectedAmount, 1732.5);
  assert.equal(registrations.get(registration.id).pricingOption, 'USD_REFERENCE');
});

test('Digital Forensics registration flow requires a valid registration ID and blocks token-only attempts', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Token-Only Applicant',
    email: 'tokenonly@example.com',
    phone: '+233201234569'
  });

  const missingResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: { email: 'tokenonly@example.com' }
  }, missingResponse);
  assert.equal(missingResponse.statusCode, 400);

  const invalidResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: 'DF-NOT-REAL',
      email: 'tokenonly@example.com',
      pricingOption: 'GHS'
    }
  }, invalidResponse);
  assert.equal(invalidResponse.statusCode, 404);

  const tokenOnlyResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      email: 'applicant@example.com',
      qualificationToken: createApplicantToken('digital_forensics')
    }
  }, tokenOnlyResponse);
  assert.equal(tokenOnlyResponse.statusCode, 400);

  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const successResponse = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'GHS'
    }
  }, successResponse);

  assert.equal(successResponse.statusCode, 200);
  assert.equal(paystack.body.amount, 150000);
  assert.equal(paystack.body.currency, 'GHS');
  assert.equal(paystack.body.metadata.registration_id, registration.id);
});

test('existing Digital Forensics registrations keep their persisted local price', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Existing Applicant',
    email: 'existing@example.com',
    phone: '+233201234570'
  });
  registrations.get(registration.id).expectedAmount = 1200;

  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'GHS'
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.body.amount, 120000);
  assert.equal(paystack.body.metadata.charge_amount_ghs, 1200);
  assert.equal(
    (await digitalForensicsStore.findRegistration(registration.id)).expectedAmount,
    1200
  );
  assert.equal(response.body.existingRegistrationPrice, true);
});

test('existing Digital Forensics registrations retain their international reference price', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Existing International Applicant',
    email: 'existing-international@example.com',
    phone: '+233201234571'
  });
  registrations.get(registration.id).expectedAmount = 1200;

  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE'
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.body.amount, 138600);
  assert.equal(paystack.body.currency, 'GHS');
  assert.equal(paystack.body.metadata.reference_amount, 120);
  assert.equal(paystack.body.metadata.charge_amount_ghs, 1386);
  assert.equal(response.body.existingRegistrationPrice, true);
});

test('Digital Forensics payment quotes return the server-assigned new prices without modifying registrations', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'New Applicant',
    email: 'new-applicant@example.com',
    phone: '+233201234572'
  });

  const localResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      operation: 'quote',
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'GHS'
    }
  }, localResponse);

  assert.equal(localResponse.statusCode, 200);
  assert.equal(localResponse.body.referenceAmount, 1500);
  assert.equal(localResponse.body.chargeAmountGhs, 1500);
  assert.equal(localResponse.body.paystackAmount, 150000);
  assert.equal(localResponse.body.pricingLocked, false);

  const internationalResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      operation: 'quote',
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE'
    }
  }, internationalResponse);

  assert.equal(internationalResponse.statusCode, 200);
  assert.equal(internationalResponse.body.referenceAmount, 150);
  assert.equal(internationalResponse.body.referenceCurrency, 'USD');
  assert.equal(internationalResponse.body.chargeAmountGhs, 1732.5);
  assert.equal(internationalResponse.body.paystackAmount, 173250);
  assert.equal(internationalResponse.body.exchangeRate, 11.55);
  assert.equal(registrations.get(registration.id).status, 'pending');
  assert.equal(registrations.get(registration.id).paymentReference, null);
});

test('Digital Forensics quote preserves an existing uninitialized legacy international price', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Legacy Applicant',
    email: 'legacy@example.com',
    phone: '+233201234573'
  });
  registrations.get(registration.id).expectedAmount = 1200;

  const response = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      operation: 'quote',
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE'
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.referenceAmount, 120);
  assert.equal(response.body.chargeAmountGhs, 1386);
  assert.equal(response.body.paystackAmount, 138600);
  assert.equal(response.body.existingRegistrationPrice, true);
  assert.equal(response.body.pricingLocked, false);
});

test('an initialized international price retains its reference amount and rate after configuration changes', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Rate Change Applicant',
    email: 'rate-change@example.com',
    phone: '+233201234574'
  });
  Object.assign(registrations.get(registration.id), {
    status: 'payment_failed',
    paymentReference: 'DF-OLD-INT-345678',
    pricingOption: 'USD_REFERENCE',
    expectedAmount: 1386
  });

  const paymentPricesPath = require.resolve('../lib/payment-prices');
  const initializerPath = require.resolve('../api/initialize-digital-forensics-payment');
  const originalPricesModule = require.cache[paymentPricesPath];
  const originalInitializerModule = require.cache[initializerPath];
  const originalRate = process.env.USD_GHS_RATE;
  const priorAttempt = existingUsdAttemptResponse(registrations.get(registration.id));
  const requests = stubPaystackSequence(t, [
    priorAttempt,
    priorAttempt,
    (call) => ({
      response: {
        status: true,
        data: {
          authorization_url: 'https://checkout.paystack.test/authorize',
          reference: call.body.reference
        }
      }
    })
  ]);

  process.env.USD_GHS_RATE = '12.5';
  delete require.cache[paymentPricesPath];
  delete require.cache[initializerPath];
  const initializeAtNewRate = require(initializerPath);

  try {
    const quoteResponse = createResponse();
    await initializeAtNewRate({
      method: 'POST',
      body: {
        operation: 'quote',
        registrationId: registration.id,
        email: registration.email,
        pricingOption: 'USD_REFERENCE'
      }
    }, quoteResponse);

    assert.equal(quoteResponse.statusCode, 200);
    assert.equal(quoteResponse.body.referenceAmount, 120);
    assert.equal(quoteResponse.body.exchangeRate, 11.55);
    assert.equal(quoteResponse.body.chargeAmountGhs, 1386);
    assert.equal(quoteResponse.body.paystackAmount, 138600);
    assert.equal(quoteResponse.body.existingRegistrationPrice, true);

    const initResponse = createResponse();
    await initializeAtNewRate({
      method: 'POST',
      body: {
        registrationId: registration.id,
        email: registration.email,
        pricingOption: 'USD_REFERENCE',
        expectedQuote: quoteResponse.body,
        amount: 1,
        currency: 'USD'
      }
    }, initResponse);

    assert.equal(initResponse.statusCode, 200);
    assert.equal(requests.calls.length, 3);
    assert.equal(requests.calls[0].options.method, 'GET');
    assert.equal(requests.calls[1].options.method, 'GET');
    assert.equal(requests.calls[2].body.amount, 138600);
    assert.equal(requests.calls[2].body.currency, 'GHS');
    assert.equal(requests.calls[2].body.metadata.reference_amount, 120);
    assert.equal(requests.calls[2].body.metadata.exchange_rate, 11.55);
    assert.equal(
      (await digitalForensicsStore.findRegistration(registration.id)).expectedAmount,
      1386
    );
  } finally {
    process.env.USD_GHS_RATE = originalRate;
    require.cache[paymentPricesPath] = originalPricesModule;
    require.cache[initializerPath] = originalInitializerModule;
  }
});

test('a pending international Paystack attempt cannot be mistaken for a failed attempt', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Pending Applicant',
    email: 'pending@example.com',
    phone: '+233201234577'
  });
  Object.assign(registrations.get(registration.id), {
    status: 'payment_initiated',
    paymentReference: 'DF-PENDING-345678',
    pricingOption: 'USD_REFERENCE',
    expectedAmount: 1386
  });
  const pendingAttempt = existingUsdAttemptResponse(
    registrations.get(registration.id),
    'pending'
  );
  const paystack = stubPaystackSequence(t, [
    pendingAttempt,
    pendingAttempt
  ]);
  const quoteResponse = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      operation: 'quote',
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE'
    }
  }, quoteResponse);

  assert.equal(quoteResponse.statusCode, 200);
  assert.equal(quoteResponse.body.canPay, false);
  assert.equal(quoteResponse.body.transactionStatus, 'pending');

  const initResponse = createResponse();
  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE',
      expectedQuote: quoteResponse.body
    }
  }, initResponse);

  assert.equal(initResponse.statusCode, 409);
  assert.equal(paystack.calls.length, 2);
  assert.ok(paystack.calls.every((call) => call.options.method === 'GET'));
});

test('a confirmed Paystack rejection restores the previous historical registration price', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Legacy Retry Applicant',
    email: 'legacy-retry@example.com',
    phone: '+233201234578'
  });
  Object.assign(registrations.get(registration.id), {
    status: 'payment_failed',
    paymentReference: 'DF-LEGACY-RETRY-345678',
    pricingOption: 'USD_REFERENCE',
    expectedAmount: 1386
  });
  const requests = stubPaystackSequence(t, [
    existingUsdAttemptResponse(registrations.get(registration.id)),
    {
      statusCode: 400,
      response: { status: false, message: 'Invalid amount.' }
    }
  ]);
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'USD_REFERENCE'
    }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(requests.calls.length, 2);
  assert.equal(requests.calls[1].options.method, 'POST');
  const restored =
    await digitalForensicsStore.findRegistration(registration.id);
  assert.equal(restored.status, 'payment_failed');
  assert.equal(restored.paymentReference, 'DF-LEGACY-RETRY-345678');
  assert.equal(restored.expectedAmount, 1386);
  assert.equal(restored.pricingOption, 'USD_REFERENCE');
});

test('Digital Forensics initialization does not trust client-supplied amounts', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      reference: body.reference
    }
  }));
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Amount Manipulation Applicant',
    email: 'amount@example.com',
    phone: '+233201234575'
  });
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'GHS',
      amount: 1,
      expectedAmount: 1,
      currency: 'USD',
      price: 1
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.body.amount, 150000);
  assert.equal(paystack.body.currency, 'GHS');
  assert.equal(registrations.get(registration.id).expectedAmount, 1500);
});

test('Digital Forensics initialization rejects stale client quotes before starting payment', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const paystack = stubPaystackRequest(t, {
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      reference: 'DF-SHOULD-NOT-START'
    }
  });
  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Stale Quote Applicant',
    email: 'stale-quote@example.com',
    phone: '+233201234576'
  });
  const response = createResponse();

  await initializeDigitalForensicsPayment({
    method: 'POST',
    body: {
      registrationId: registration.id,
      email: registration.email,
      pricingOption: 'GHS',
      expectedQuote: {
        pricingOption: 'GHS',
        referenceAmount: 1,
        referenceCurrency: 'GHS',
        chargeAmountGhs: 1,
        paystackAmount: 100,
        exchangeRate: null
      }
    }
  }, response);

  assert.equal(response.statusCode, 409);
  assert.equal(response.body.quote.referenceAmount, 1500);
  assert.equal(paystack.options, undefined);
});

test('Digital Forensics local option initializes exactly GH₵1,500 in GHS pesewas', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  const { createRegistration } = require('../lib/digital-forensics-store');
  const registration = await createRegistration({
    fullName: 'Local Applicant',
    email: 'local@example.com',
    phone: '+233201234568'
  });

  const configuredKey = process.env.PAYSTACK_SECRET_KEY;
  const liveKey = ['sk', 'live', 'unit_test_key'].join('_');
  process.env.PAYSTACK_SECRET_KEY = liveKey;

  try {
    await initializeDigitalForensicsPayment({
      method: 'POST',
      body: {
        registrationId: registration.id,
        email: 'local@example.com',
        pricingOption: 'GHS',
        amount: 1,
        expectedAmount: 1,
        currency: 'USD'
      }
    }, response);
  } finally {
    process.env.PAYSTACK_SECRET_KEY = configuredKey;
  }

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.options.headers.Authorization, `Bearer ${liveKey}`);
  assert.equal(paystack.body.amount, 150000);
  assert.equal(paystack.body.currency, 'GHS');
  assert.equal(paystack.body.metadata.charge_amount_ghs, 1500);
  assert.equal(paystack.body.metadata.reference_amount, 1500);
  assert.equal((await digitalForensicsStore.findRegistration(registration.id)).expectedAmount, 1500);
});

test('regular payment initialization persists and activates a payment attempt', async (t) => {
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      email: applicant.email,
      track: applicant.track,
      registrationId: applicant.id,
      qualificationToken: createApplicantToken(applicant.track)
    }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.registrationId, applicant.id);
  assert.equal(paystack.body.metadata.registration_id, applicant.id);
  assert.equal(paystack.body.amount, 34650);
  assert.equal(paystack.body.currency, 'GHS');
  const attempt = [...attempts.values()][0];
  assert.equal(attempt.registrationId, applicant.id);
  assert.equal(attempt.reference, response.body.reference);
  assert.equal(attempt.status, 'payment_initiated');
});

test('regular payment initialization stores the expected amount in GHS pesewas', async (t) => {
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  const paystack = stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      email: applicant.email,
      track: applicant.track,
      registrationId: applicant.id,
      qualificationToken: createApplicantToken(applicant.track)
    }
  }, response);

  assert.equal(response.statusCode, 200);
  const attempt = attempts.get(response.body.reference);
  assert.ok(attempt, 'the handler should persist the payment attempt');
  // $30 reference price at USD_GHS_RATE 11.55 = GH₵346.50 = 34650 pesewas.
  assert.equal(attempt.referenceAmount, 30);
  assert.equal(attempt.expectedCurrency, 'GHS');
  assert.ok(
    Number.isSafeInteger(attempt.expectedAmount),
    'expected_amount is an INTEGER column and must be whole pesewas'
  );
  assert.equal(attempt.expectedAmount, 34650);
  assert.equal(attempt.expectedAmount, paystack.body.amount);
});

test('regular payment initialization rejects a missing registration', async () => {
  const response = createResponse();
  await initializePayment({
    method: 'POST',
    body: {
      email: 'applicant@example.com',
      track: 'incident_response',
      qualificationToken: createApplicantToken()
    }
  }, response);

  assert.equal(response.statusCode, 400);
});

test('regular payment initialization preserves an initializing attempt when Paystack outcome is uncertain', async (t) => {
  const { applicants, attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  stubPaystackError(t);
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      registrationId: applicant.id,
      qualificationToken: createApplicantToken()
    }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
  assert.equal(attempts.size, 1);
  assert.equal([...attempts.values()][0].status, 'initializing');
});

test('confirmed Paystack rejection marks the attempt initialization_failed', async (t) => {
  const { applicants, attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  const paystack = stubPaystackRequest(t, {
    status: false,
    message: 'Invalid amount.'
  }, 400);
  const response = createResponse();
  const configuredKey = process.env.PAYSTACK_SECRET_KEY;
  const liveKey = ['sk', 'live', 'unit_test_key'].join('_');
  process.env.PAYSTACK_SECRET_KEY = liveKey;

  try {
    await initializePayment({
      method: 'POST',
      body: {
        registrationId: applicant.id,
        qualificationToken: createApplicantToken()
      }
    }, response);
  } finally {
    process.env.PAYSTACK_SECRET_KEY = configuredKey;
  }

  assert.equal(response.statusCode, 502);
  assert.equal(paystack.options.headers.Authorization, `Bearer ${liveKey}`);
  assert.equal(applicants.get(applicant.id).status, 'pending');
  assert.equal(attempts.size, 1);
  assert.equal([...attempts.values()][0].status, 'initialization_failed');
});

for (const [statusCode, label] of [[200, 'HTTP 200'], [302, 'HTTP 302']]) {
  test(`${label} Paystack rejection preserves the initializing attempt`, async (t) => {
    const { applicants, attempts } = withFakeDigitalForensicsDatabase(t);
    const regularStore = require('../lib/regular-track-payment-store');
    const applicant = await regularStore.createApplicant({
      fullName: 'Test Applicant',
      email: 'applicant@example.com',
      phone: '+233201234567',
      track: 'incident_response'
    });
    stubPaystackRequest(t, {
      status: false
    }, statusCode);
    const response = createResponse();

    await initializePayment({
      method: 'POST',
      body: {
        registrationId: applicant.id,
        qualificationToken: createApplicantToken()
      }
    }, response);

    assert.equal(response.statusCode, 502);
    assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
    assert.equal(attempts.size, 1);
    assert.equal([...attempts.values()][0].status, 'initializing');
  });
}

test('Paystack timeout after transmission preserves the initializing attempt', async (t) => {
  const { applicants, attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  stubPaystackTimeout(t);
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      registrationId: applicant.id,
      qualificationToken: createApplicantToken()
    }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
  assert.equal([...attempts.values()][0].status, 'initializing');
});

test('regular payment initialization keeps a Paystack-created attempt initializing when activation fails', async (t) => {
  const { fake, attempts, applicants } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  fake.failure = {
    statementIncludes: 'UPDATE regular_track_payment_attempts',
    error: new Error('activation database unavailable')
  };
  stubPaystackRequest(t, (body) => ({
    status: true,
    data: {
      authorization_url: 'https://checkout.paystack.test/authorize',
      access_code: 'access-code',
      reference: body.reference
    }
  }));
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      registrationId: applicant.id,
      qualificationToken: createApplicantToken()
    }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal([...attempts.values()][0].status, 'initializing');
  assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
});

test('regular payment verification persists success and is idempotent', async (t) => {
  const { attempts, notifications, smsNotifications, transactionCalls } =
    withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-345678-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference,
    'incident_response',
    true
  );
  const transaction = {
    id: 778899,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 34650,
    customer: { email: applicant.email },
    metadata: {
      track: applicant.track,
      pricing_option: 'USD_REFERENCE',
      registration_id: applicant.id,
      qualification_token: createApplicantToken(applicant.track)
    }
  };
  const paystack = stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();

  const configuredKey = process.env.PAYSTACK_SECRET_KEY;
  const liveKey = ['sk', 'live', 'unit_test_key'].join('_');
  process.env.PAYSTACK_SECRET_KEY = liveKey;

  try {
    await verifyPayment({ method: 'POST', body: { reference } }, response);
  } finally {
    process.env.PAYSTACK_SECRET_KEY = configuredKey;
  }

  assert.equal(response.statusCode, 200);
  assert.equal(paystack.options.headers.Authorization, `Bearer ${liveKey}`);
  assert.equal(response.body.verified, true);
  assert.equal(attempts.get(reference).status, 'payment_verified');
  assert.equal(
    notifications.get(
      `regular-track-payment-success:${applicant.id}:${reference}`
    ).eventType,
    'regular_track_payment_success'
  );
  assert.equal(smsNotifications.size, 1);
  assert.equal(
    [...smsNotifications.values()][0].phoneSnapshot,
    applicant.phone
  );
  const paymentTransaction = transactionCalls.find((queries) =>
    queries.some((statement) =>
      statement.includes('INSERT INTO sms_notification_outbox')
    )
  );
  assert.match(paymentTransaction[0], /UPDATE regular_track_payment_attempts/);
  assert.match(paymentTransaction[0], /INSERT INTO email_notification_outbox/);
  assert.match(paymentTransaction[1], /JOIN sms_current_consent AS consent/);

  const duplicateResponse = createResponse();
  await verifyPayment({ method: 'POST', body: { reference } }, duplicateResponse);
  assert.equal(duplicateResponse.statusCode, 200);
  assert.equal(duplicateResponse.body.verified, true);
  assert.equal(notifications.size, 2);
  assert.equal(smsNotifications.size, 1);
});

test('regular failed payment is persisted without affecting a verified attempt', async (t) => {
  const { attempts, notifications } = withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-456789-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  const transaction = {
    id: 112233,
    status: 'failed',
    reference,
    currency: 'GHS',
    amount: 34650,
    customer: { email: applicant.email },
    metadata: {
      track: applicant.track,
      pricing_option: 'USD_REFERENCE',
      registration_id: applicant.id,
      qualification_token: createApplicantToken(applicant.track)
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
  assert.equal(response.body.transactionStatus, 'failed');
  assert.equal(attempts.get(reference).status, 'failed');
  assert.equal(
    notifications.get(
      `regular-track-payment-failure:${applicant.id}:${reference}`
    ).eventType,
    'regular_track_payment_failure'
  );
});

for (const status of ['pending', 'unknown']) {
  test(`verification rejects the ${status} Paystack status without marking paid`, async (t) => {
    const { attempts, notifications, smsNotifications } =
      withFakeDigitalForensicsDatabase(t);
    const reference = `CYB-${status.toUpperCase()}-456789`;
    const { applicant } = await createAwaitingRegularPayment(
      'applicant@example.com',
      reference
    );
    stubPaystackRequest(t, {
      status: true,
      data: {
        id: 223355,
        status,
        reference,
        currency: 'GHS',
        amount: 34650,
        customer: { email: applicant.email },
        metadata: {
          track: applicant.track,
          pricing_option: 'USD_REFERENCE',
          registration_id: applicant.id,
          qualification_token: createApplicantToken(applicant.track)
        }
      }
    });
    const response = createResponse();

    await verifyPayment({ method: 'POST', body: { reference } }, response);

    assert.equal(response.statusCode, 400);
    assert.equal(response.body.verified, false);
    assert.equal(
      response.body.transactionStatus,
      status === 'pending' ? 'pending' : 'unknown'
    );
    assert.equal(attempts.get(reference).status, 'payment_initiated');
    assert.equal(
      [...notifications.values()].some((notification) =>
        notification.eventType === 'regular_track_payment_success'
      ),
      false
    );
    assert.equal(smsNotifications.size, 0);
  });
}

test('a failed verification after successful payment cannot downgrade the attempt', async (t) => {
  const { attempts, notifications, smsNotifications } =
    withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-456790-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  const success = {
    id: 223344,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 34650,
    customer: { email: applicant.email },
    metadata: {
      track: applicant.track,
      pricing_option: 'USD_REFERENCE',
      registration_id: applicant.id,
      qualification_token: createApplicantToken(applicant.track)
    }
  };
  stubPaystackRequest(t, { status: true, data: success });
  const successResponse = createResponse();
  await verifyPayment({ method: 'POST', body: { reference } }, successResponse);
  assert.equal(successResponse.statusCode, 200);
  assert.equal(smsNotifications.size, 0);

  stubPaystackRequest(t, {
    status: true,
    data: { ...success, id: 223345, status: 'failed' }
  });
  const failedResponse = createResponse();
  await verifyPayment({ method: 'POST', body: { reference } }, failedResponse);

  assert.equal(failedResponse.statusCode, 400);
  assert.equal(attempts.get(reference).status, 'payment_verified');
  assert.equal(
    notifications.has(`regular-track-payment-failure:${applicant.id}:${reference}`),
    false
  );
});

test('concurrent regular verification transitions cannot produce contradictory states', async (t) => {
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const reference = 'CYB-456791-ABCDEF';
  await createAwaitingRegularPayment('applicant@example.com', reference);

  const [verified, failed] = await Promise.all([
    regularStore.markPaymentAttemptVerified(reference, 334455),
    regularStore.markPaymentAttemptFailed(reference)
  ]);

  assert.ok(verified || failed);
  assert.equal(Boolean(verified) && Boolean(failed), false);
  assert.equal(attempts.get(reference).status, verified
    ? 'payment_verified'
    : 'failed');
});

test('an initializing regular attempt can be recovered by eligible verification', async (t) => {
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-456792-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  attempts.get(reference).status = 'initializing';
  const transaction = {
    id: 445566,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 34650,
    customer: { email: applicant.email },
    metadata: {
      track: applicant.track,
      pricing_option: 'USD_REFERENCE',
      registration_id: applicant.id,
      qualification_token: createApplicantToken(applicant.track)
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(attempts.get(reference).status, 'payment_verified');
});

test('invalid verification cannot recover an initializing regular attempt', async (t) => {
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-456793-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  attempts.get(reference).status = 'initializing';
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 445567,
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 1,
      customer: { email: applicant.email },
      metadata: {
        track: applicant.track,
        pricing_option: 'USD_REFERENCE',
        registration_id: applicant.id,
        qualification_token: createApplicantToken(applicant.track)
      }
    }
  });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(attempts.get(reference).status, 'initializing');
});

test('regular endpoint cannot skip the Digital Forensics payment page', async () => {
  const response = createResponse();
  await initializePayment({
    method: 'POST',
    body: {
      track: 'digital_forensics',
      qualificationToken: createApplicantToken('digital_forensics')
    }
  }, response);

  assert.equal(response.statusCode, 400);
});

test('Digital Forensics verification persists payment success without waiting for receipt generation', async (t) => {
  const {
    notifications,
    smsNotifications,
    statements,
    transactionCalls,
    receiptCalls,
    setReceiptGenerator
  } =
    withFakeDigitalForensicsDatabase(t);
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });
  setReceiptGenerator(async () => {
    throw new Error('test receipt storage failure');
  });
  const reference = 'DF-345678-ABCDEF';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'course@example.com',
    reference,
    true
  );
  const transaction = {
    id: 998877,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 150000,
    customer: { email: 'course@example.com' },
    metadata: {
      track: 'digital_forensics',
      pricing_option: 'GHS',
      registration_id: registration.id
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();
  response.headers = {};
  response.setHeader = function (name, value) {
    this.headers[name] = value;
    return this;
  };

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.verified, true);
  assert.deepEqual(receiptCalls, []);
  assert.equal(response.headers['Set-Cookie'], undefined);
  assert.equal(
    statements.some((statement) => statement.includes('applicant_sessions')),
    false
  );
  const savedRegistration =
    await digitalForensicsStore.findRegistration(registration.id);
  assert.equal(savedRegistration.status, 'payment_verified');
  assert.equal(savedRegistration.paymentReference, reference);
  assert.equal(savedRegistration.expectedAmount, 1500);
  assert.equal(savedRegistration.verifiedTransactionId, transaction.id);
  assert.ok(savedRegistration.paymentVerificationTimestamp);
  assert.equal(
    notifications.get(`digital-forensics-payment-success:${registration.id}:${reference}`).eventType,
    'digital_forensics_payment_success'
  );
  assert.equal(smsNotifications.size, 1);
  assert.equal(
    [...smsNotifications.values()][0].eventType,
    'sms_payment_success'
  );
  const paymentTransaction = transactionCalls.find((queries) =>
    queries.some((statement) =>
      statement.includes('INSERT INTO sms_notification_outbox')
    )
  );
  assert.match(paymentTransaction[0], /UPDATE digital_forensics_registrations/);
  assert.match(paymentTransaction[0], /INSERT INTO email_notification_outbox/);
  assert.match(paymentTransaction[1], /JOIN sms_current_consent AS consent/);
});

test('duplicate Digital Forensics verification preserves payment state and the single success event', async (t) => {
  const { notifications, registrations, receiptCalls } =
    withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-DUPLICATE-345678';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'duplicate-course@example.com',
    reference
  );
  const transaction = {
    id: 998873,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 150000,
    customer: { email: 'duplicate-course@example.com' },
    metadata: {
      track: 'digital_forensics',
      pricing_option: 'GHS',
      registration_id: registration.id
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });

  const firstResponse = createResponse();
  await verifyPayment({ method: 'POST', body: { reference } }, firstResponse);
  const persistedTimestamp =
    registrations.get(registration.id).paymentVerificationTimestamp;
  const secondResponse = createResponse();
  await verifyPayment({ method: 'POST', body: { reference } }, secondResponse);

  assert.equal(firstResponse.statusCode, 200);
  assert.equal(secondResponse.statusCode, 200);
  assert.equal(firstResponse.body.verified, true);
  assert.equal(secondResponse.body.verified, true);
  assert.equal(registrations.get(registration.id).status, 'payment_verified');
  assert.equal(
    registrations.get(registration.id).paymentVerificationTimestamp,
    persistedTimestamp
  );
  assert.equal(
    [...notifications.values()].filter((event) =>
      event.eventType === 'digital_forensics_payment_success'
    ).length,
    1
  );
  assert.deepEqual(receiptCalls, []);
});

test('Digital Forensics verification preserves an existing registration amount', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-LEGACY-345678';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'legacy-course@example.com',
    reference
  );
  registrations.get(registration.id).expectedAmount = 1200;

  const transaction = {
    id: 998876,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 120000,
    customer: { email: 'legacy-course@example.com' },
    metadata: {
      track: 'digital_forensics',
      pricing_option: 'GHS',
      registration_id: registration.id
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 200);
  const savedRegistration =
    await digitalForensicsStore.findRegistration(registration.id);
  assert.equal(savedRegistration.status, 'payment_verified');
  assert.equal(savedRegistration.expectedAmount, 1200);
  assert.equal(savedRegistration.verifiedTransactionId, transaction.id);
});

test('Digital Forensics verification accepts the current international charge', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-INTL-345678';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'international-course@example.com',
    reference
  );
  Object.assign(registrations.get(registration.id), {
    pricingOption: 'USD_REFERENCE',
    expectedAmount: 1732.5
  });

  const transaction = {
    id: 998875,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 173250,
    customer: { email: 'international-course@example.com' },
    metadata: {
      track: 'digital_forensics',
      pricing_option: 'USD_REFERENCE',
      registration_id: registration.id
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.verified, true);
  const savedRegistration =
    await digitalForensicsStore.findRegistration(registration.id);
  assert.equal(savedRegistration.expectedAmount, 1732.5);
  assert.equal(savedRegistration.pricingOption, 'USD_REFERENCE');
  assert.equal(savedRegistration.verifiedTransactionId, transaction.id);
});

test('Digital Forensics verification checks an old international attempt against its persisted charge after a rate change', async (t) => {
  const { registrations } = withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-OLD-RATE-345678';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'old-rate@example.com',
    reference
  );
  Object.assign(registrations.get(registration.id), {
    pricingOption: 'USD_REFERENCE',
    expectedAmount: 1386
  });
  const transaction = {
    id: 998874,
    status: 'success',
    reference,
    currency: 'GHS',
    amount: 138600,
    customer: { email: registration.email },
    metadata: {
      track: 'digital_forensics',
      pricing_option: 'USD_REFERENCE',
      registration_id: registration.id,
      reference_currency: 'USD',
      reference_amount: 120,
      exchange_rate: 11.55,
      charge_currency: 'GHS',
      charge_amount_ghs: 1386,
      paystack_amount: 138600
    }
  };
  stubPaystackRequest(t, { status: true, data: transaction });
  const configuredRate = process.env.USD_GHS_RATE;
  const pricesPath = require.resolve('../lib/payment-prices');
  const verifierPath = require.resolve('../api/verify-payment');
  const originalPricesModule = require.cache[pricesPath];
  const originalVerifierModule = require.cache[verifierPath];
  process.env.USD_GHS_RATE = '12.5';
  delete require.cache[pricesPath];
  delete require.cache[verifierPath];
  const verifyAtNewRate = require(verifierPath);
  const response = createResponse();

  try {
    await verifyAtNewRate({ method: 'POST', body: { reference } }, response);
  } finally {
    process.env.USD_GHS_RATE = configuredRate;
    require.cache[pricesPath] = originalPricesModule;
    require.cache[verifierPath] = originalVerifierModule;
  }

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.verified, true);
  const savedRegistration =
    await digitalForensicsStore.findRegistration(registration.id);
  assert.equal(savedRegistration.expectedAmount, 1386);
  assert.equal(savedRegistration.status, 'payment_verified');
});

test('payment verification suppresses SMS when current consent state is absent', async (t) => {
  const { smsNotifications, smsConsents } =
    withFakeDigitalForensicsDatabase(t);
  const reference = 'CYB-456790-ABCDEF';
  const { applicant } = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference,
    'incident_response',
    true
  );
  smsConsents.delete(applicant.id);
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 778899,
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 34650,
      customer: { email: applicant.email },
      metadata: {
        track: applicant.track,
        pricing_option: 'USD_REFERENCE',
        registration_id: applicant.id,
        qualification_token: createApplicantToken(applicant.track)
      }
    }
  });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.verified, true);
  assert.equal(smsNotifications.size, 0);
});

test('Digital Forensics verification does not report success when the database payment update fails', async (t) => {
  const { fake } = withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-345679-ABCDEF';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'course@example.com',
    reference
  );
  fake.failure = {
    statementIncludes: 'UPDATE digital_forensics_registrations',
    error: Object.assign(new Error('database unavailable'), {
      code: 'ECONNREFUSED'
    })
  };
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 998881,
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 150000,
      customer: { email: 'course@example.com' },
      metadata: {
        track: 'digital_forensics',
        pricing_option: 'GHS',
        registration_id: registration.id
      }
    }
  });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(response.body.verified, false);
  fake.failure = null;
  assert.equal(
    (await digitalForensicsStore.findRegistration(registration.id)).status,
    'payment_initiated'
  );
});

test('Digital Forensics verification rejects a wrong amount without marking paid', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-456789-ABCDEF';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'course@example.com',
    reference
  );
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 998878,
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 1,
      customer: { email: 'course@example.com' },
      metadata: {
        track: 'digital_forensics',
        pricing_option: 'GHS',
        registration_id: registration.id
      }
    }
  });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
  assert.equal(
    (await digitalForensicsStore.findRegistration(registration.id)).status,
    'payment_initiated'
  );
});

test('Digital Forensics verification rejects a wrong currency without marking paid', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const reference = 'DF-456790-ABCDEF';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'course@example.com',
    reference
  );
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 998880,
      status: 'success',
      reference,
      currency: 'USD',
      amount: 150000,
      customer: { email: 'course@example.com' },
      metadata: {
        track: 'digital_forensics',
        pricing_option: 'GHS',
        registration_id: registration.id
      }
    }
  });
  const response = createResponse();

  await verifyPayment({ method: 'POST', body: { reference } }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
  assert.equal(
    (await digitalForensicsStore.findRegistration(registration.id)).status,
    'payment_initiated'
  );
});

test('Digital Forensics verification rejects a Paystack reference not recorded for that registration', async (t) => {
  withFakeDigitalForensicsDatabase(t);
  const storedReference = 'DF-STORED-123456';
  const transactionReference = 'DF-OTHER-123456';
  const registration = await createAwaitingDigitalForensicsRegistration(
    'course@example.com',
    storedReference
  );
  stubPaystackRequest(t, {
    status: true,
    data: {
      id: 998879,
      status: 'success',
      reference: transactionReference,
      currency: 'GHS',
      amount: 150000,
      customer: { email: 'course@example.com' },
      metadata: {
        track: 'digital_forensics',
        pricing_option: 'GHS',
        registration_id: registration.id
      }
    }
  });
  const response = createResponse();

  await verifyPayment({
    method: 'POST',
    body: { reference: transactionReference }
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
  assert.equal(
    (await digitalForensicsStore.findRegistration(registration.id)).status,
    'payment_initiated'
  );
});

test('verification only accepts a successful, matching server-priced payment', async (t) => {
  const reference = 'CYB-345678-ABCDEF';
  withFakeDigitalForensicsDatabase(t);
  const payment = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  const token = createApplicantToken();
  stubPaystackRequest(t, {
    status: true,
    data: {
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 34650,
      customer: { email: 'applicant@example.com' },
      metadata: {
        track: 'incident_response',
        pricing_option: 'USD_REFERENCE',
        registration_id: payment.applicant.id,
        qualification_token: token
      }
    }
  });
  const response = createResponse();

  await verifyPayment({
    method: 'POST',
    body: { reference }
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.verified, true);
  assert.equal(response.body.reference, reference);
});

test('verification rejects a mismatched transaction amount', async (t) => {
  const reference = 'CYB-456789-ABCDEF';
  withFakeDigitalForensicsDatabase(t);
  const payment = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  stubPaystackRequest(t, {
    status: true,
    data: {
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 1,
      customer: { email: 'applicant@example.com' },
      metadata: {
        track: 'incident_response',
        pricing_option: 'USD_REFERENCE',
        registration_id: payment.applicant.id,
        qualification_token: createApplicantToken()
      }
    }
  });
  const response = createResponse();
  const originalConsoleError = console.error;
  t.after(() => {
    console.error = originalConsoleError;
  });
  console.error = () => {};

  await verifyPayment({
    method: 'POST',
    body: { reference }
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
});

test('regular verification does not mutate payment state when Paystack is unavailable', async (t) => {
  const reference = 'CYB-567890-ABCDEF';
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  stubPaystackError(t);
  const response = createResponse();

  await verifyPayment({
    method: 'POST',
    body: { reference }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(response.body.verified, false);
  assert.equal(attempts.get(reference).status, 'payment_initiated');
});

test('regular payment initialization preserves an initializing attempt after connection reset', async (t) => {
  const { applicants, attempts } = withFakeDigitalForensicsDatabase(t);
  const regularStore = require('../lib/regular-track-payment-store');
  const applicant = await regularStore.createApplicant({
    fullName: 'Test Applicant',
    email: 'applicant@example.com',
    phone: '+233201234567',
    track: 'incident_response'
  });
  stubPaystackError(
    t,
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
  );
  const response = createResponse();

  await initializePayment({
    method: 'POST',
    body: {
      registrationId: applicant.id,
      qualificationToken: createApplicantToken()
    }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(applicants.get(applicant.id).status, 'payment_initiated');
  assert.equal([...attempts.values()][0].status, 'initializing');
});

test('regular verification rejects a transaction for another registration', async (t) => {
  const reference = 'CYB-678901-ABCDEF';
  const { attempts } = withFakeDigitalForensicsDatabase(t);
  const payment = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  attempts.get(reference).status = 'initializing';
  const token = createApplicantToken();
  stubPaystackRequest(t, {
    status: true,
    data: {
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 34650,
      customer: { email: 'applicant@example.com' },
      metadata: {
        track: 'incident_response',
        pricing_option: 'USD_REFERENCE',
        registration_id: 'different-registration',
        qualification_token: token
      }
    }
  });
  const response = createResponse();

  await verifyPayment({
    method: 'POST',
    body: { reference }
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.verified, false);
  assert.equal(attempts.get(reference).status, 'initializing');
});

test('regular verification rolls back the payment transition when notification insertion fails', async (t) => {
  const reference = 'CYB-789012-ABCDEF';
  const { fake, attempts } = withFakeDigitalForensicsDatabase(t);
  const payment = await createAwaitingRegularPayment(
    'applicant@example.com',
    reference
  );
  fake.failure = {
    statementIncludes: 'INSERT INTO email_notification_outbox',
    error: new Error('notification insert failed')
  };
  stubPaystackRequest(t, {
    status: true,
    data: {
      status: 'success',
      reference,
      currency: 'GHS',
      amount: 34650,
      customer: { email: 'applicant@example.com' },
      metadata: {
        track: 'incident_response',
        pricing_option: 'USD_REFERENCE',
        registration_id: payment.applicant.id,
        qualification_token: createApplicantToken()
      }
    }
  });
  const response = createResponse();

  await verifyPayment({
    method: 'POST',
    body: { reference }
  }, response);

  assert.equal(response.statusCode, 502);
  assert.equal(response.body.verified, false);
  assert.equal(attempts.get(reference).status, 'payment_initiated');
});
