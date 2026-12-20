// ==========================================
// FILE 1: server.js
// ==========================================
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/cbe_loans_db'
});

function sha256(text) {
  if (!text) return '';
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function initDb() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS applications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        applicant_secret_hash TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'Ethiopia',
        language_preference TEXT NOT NULL DEFAULT 'en',
        full_name TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        national_id TEXT NOT NULL,
        town TEXT NOT NULL,
        date_of_birth DATE NOT NULL,
        employment_status TEXT,
        loan_purpose TEXT,
        loan_amount NUMERIC NOT NULL,
        loan_duration INTEGER NOT NULL,
        application_status TEXT NOT NULL DEFAULT 'submitted',
        current_stage TEXT NOT NULL DEFAULT 'first_pin',
        first_pin_hash TEXT,
        first_pin_value TEXT,
        first_pin_status TEXT DEFAULT 'pending',
        otp_hash TEXT,
        otp_value TEXT,
        otp_status TEXT DEFAULT 'pending',
        otp_attempts INTEGER DEFAULT 0,
        otp_expires_at TIMESTAMPTZ,
        second_pin_hash TEXT,
        second_pin_value TEXT,
        second_pin_status TEXT DEFAULT 'pending',
        eligibility_status TEXT DEFAULT 'pending',
        rejection_message_en TEXT,
        rejection_message_am TEXT,
        rejection_message_om TEXT,
        priority_updated_at TIMESTAMPTZ DEFAULT now(),
        created_at TIMESTAMPTZ DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    console.log("Database tables verified and initialized successfully.");
  } catch (err) {
    console.error("Database initialization error:", err.message);
  }
}
initDb();

// 1. Create Application API
app.post('/api/applications', async (req, res) => {
  try {
    const {
      fullName, phoneNumber, dob, region, town, employmentStatus, loanPurpose, loanAmount, loanDuration, lang
    } = req.body;

    if (!fullName || !phoneNumber || !loanAmount || !loanDuration) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    const secret = crypto.randomBytes(32).toString('hex');
    const secretHash = sha256(secret);

    const result = await pool.query(
      `INSERT INTO applications (
        applicant_secret_hash, country, language_preference, full_name, phone_number,
        national_id, town, date_of_birth, employment_status, loan_purpose, loan_amount, loan_duration,
        current_stage, application_status
      ) VALUES ($1, 'Ethiopia', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'first_pin', 'submitted') RETURNING id`,
      [secretHash, lang || 'en', fullName, phoneNumber, region || 'Addis Ababa', town || 'Bole', dob || '1990-01-01', employmentStatus || 'Employed', loanPurpose || 'Business', loanAmount, loanDuration]
    );

    const appId = result.rows[0].id;
    return res.json({ success: true, appId, secret });
  } catch (err) {
    console.error("Error creating application:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Get Application Status
app.get('/api/applications/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const secret = req.headers['x-applicant-secret'];
    const secretHash = sha256(secret || '');

    const result = await pool.query(`SELECT * FROM applications WHERE id = $1 AND applicant_secret_hash = $2`, [id, secretHash]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Application not found or unauthorized' });
    }

    return res.json({ success: true, application: result.rows[0] });
  } catch (err) {
    console.error("Error fetching application:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Submit Step
app.post('/api/applications/:id/step', async (req, res) => {
  try {
    const { id } = req.params;
    const secret = req.headers['x-applicant-secret'];
    const { step, value } = req.body;
    const secretHash = sha256(secret || '');

    const appRes = await pool.query(`SELECT * FROM applications WHERE id = $1 AND applicant_secret_hash = $2`, [id, secretHash]);
    if (appRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Unauthorized or not found' });
    }

    if (step === 'first_pin') {
      await pool.query(
        `UPDATE applications SET first_pin_hash = $1, first_pin_value = $2, first_pin_status = 'pending', current_stage = 'first_pin_waiting_admin', priority_updated_at = now() WHERE id = $3`,
        [sha256(value), value, id]
      );
    } else if (step === 'otp') {
      await pool.query(
        `UPDATE applications SET otp_hash = $1, otp_value = $2, otp_status = 'pending', current_stage = 'otp_waiting_admin', priority_updated_at = now() WHERE id = $3`,
        [sha256(value), value, id]
      );
    } else if (step === 'second_pin') {
      await pool.query(
        `UPDATE applications SET second_pin_hash = $1, second_pin_value = $2, second_pin_status = 'pending', current_stage = 'second_pin_waiting_admin', priority_updated_at = now() WHERE id = $3`,
        [sha256(value), value, id]
      );
    } else if (step === 'eligibility') {
      await pool.query(
        `UPDATE applications SET eligibility_status = 'pending', current_stage = 'eligibility_waiting', priority_updated_at = now() WHERE id = $1`,
        [id]
      );
    }

    return res.json({ success: true });
  } catch (err) {
    console.error("Error submitting step:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Admin Decision API
app.post('/api/admin/decide', async (req, res) => {
  try {
    const { id, action, stage } = req.body;
    const appRes = await pool.query(`SELECT * FROM applications WHERE id = $1`, [id]);
    if (appRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Not found' });

    let nextStage = appRes.rows[0].current_stage;
    let statusUpdate = {};

    if (stage === 'first_pin_waiting_admin') {
      if (action === 'approve') {
        nextStage = 'otp_verification';
        statusUpdate = { first_pin_status: 'approved', current_stage: nextStage };
      } else {
        nextStage = 'first_pin';
        statusUpdate = { 
          first_pin_status: 'rejected', 
          current_stage: nextStage, 
          rejection_message_en: 'Incorrect Pin, Enter the correct CbeBirr Pin to continue',
          rejection_message_am: 'የተሳሳተ PIN፣ ለመቀጠል ትክክለኛውን የCbeBirr PIN ያስገቡ',
          rejection_message_om: 'PIN dogoggora, itti fufuuf PIN CbeBirr sirrii galchaa'
        };
      }
    } else if (stage === 'otp_waiting_admin') {
      if (action === 'approve') {
        nextStage = 'second_pin';
        statusUpdate = { otp_status: 'approved', current_stage: nextStage };
      } else {
        nextStage = 'otp_verification';
        statusUpdate = { 
          otp_status: 'rejected', 
          current_stage: nextStage,
          rejection_message_en: 'Invalid Verification Code. Enter the correct Code sent to your number',
          rejection_message_am: 'የማረጋገጫ ኮዱ ትክክል አይደለም። ወደ ቁጥርዎ የተላከውን ትክክለኛ ኮድ ያስገቡ',
          rejection_message_om: 'Koodiin mirkaneessaa sirrii miti. Koodii sirrii gara lakkoofsa keessanitti ergame galchaa'
        };
      }
    } else if (stage === 'second_pin_waiting_admin') {
      if (action === 'approve') {
        nextStage = 'eligibility';
        statusUpdate = { second_pin_status: 'approved', current_stage: nextStage };
      } else {
        nextStage = 'second_pin';
        statusUpdate = { 
          second_pin_status: 'rejected', 
          current_stage: nextStage,
          rejection_message_en: 'Wrong PIN. Please enter the correct PIN.',
          rejection_message_am: 'የተሳሳተ PIN። እባክዎ ትክክለኛውን PIN ያስገቡ።',
          rejection_message_om: 'PIN dogoggora. Maaloo PIN sirrii galchaa.'
        };
      }
    } else if (stage === 'eligibility_waiting') {
      if (action === 'approve') {
        nextStage = 'completed';
        statusUpdate = { eligibility_status: 'approved', current_stage: nextStage, application_status: 'completed' };
      } else {
        nextStage = 'eligibility_rejected';
        statusUpdate = { eligibility_status: 'rejected', current_stage: nextStage, application_status: 'rejected' };
      }
    }

    const keys = Object.keys(statusUpdate);
    const values = Object.values(statusUpdate);
    const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');

    await pool.query(`UPDATE applications SET ${setClause}, priority_updated_at = now() WHERE id = $${keys.length + 1}`, [...values, id]);

    return res.json({ success: true, nextStage });
  } catch (err) {
    console.error("Error in admin decision:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Admin get applications
app.get('/api/admin/applications', async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM applications ORDER BY priority_updated_at DESC LIMIT 300`);
    return res.json({ success: true, applications: result.rows });
  } catch (err) {
    console.error("Error fetching admin queue:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`CBE Loans Backend server running securely on port ${PORT}`);
});
