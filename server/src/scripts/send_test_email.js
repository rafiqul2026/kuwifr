// server/src/scripts/send_test_email.js
//
// Sends one test email through the same service the app uses (Resend first,
// SMTP fallback), to check the email settings in .env.
//
// Usage (from /server):
//   node src/scripts/send_test_email.js you@example.com
require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const EmailService = require('../services/email.service');

const to = process.argv[2];
if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
  console.error('Usage: node src/scripts/send_test_email.js you@example.com');
  process.exit(1);
}

EmailService.sendEmail({
  to,
  subject: 'KUWIFR email test',
  html: '<p>This is a test email from KUWIFR. If you can read this, member emails are working.</p>'
})
  .then((result) => {
    if (result.simulated) {
      console.log('No email service is configured (RESEND_API_KEY or SMTP_HOST/SMTP_USER) — the email was only logged.');
      process.exit(1);
    }
    if (!result.success) {
      console.error('Sending failed:', result.error);
      process.exit(1);
    }
    console.log(`Sent to ${to}. Check the inbox (and spam folder).`);
  })
  .catch((err) => {
    console.error('Sending failed:', err.message);
    process.exit(1);
  });
