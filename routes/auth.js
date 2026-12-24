const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { requireGuest } = require('../middleware/auth');

// GET /login
router.get('/login', requireGuest, (req, res) => {
  res.render('auth/login', {
    title: 'Login',
    error: null
  });
});

// POST /login
router.post('/login', requireGuest, async (req, res) => {
  try {
    const { email, password } = req.body;

    // Validate input
    if (!email || !password) {
      return res.render('auth/login', {
        title: 'Login',
        error: 'Please provide email and password'
      });
    }

    // Find user
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.render('auth/login', {
        title: 'Login',
        error: 'Invalid email or password'
      });
    }

    // An expired demo is deleted by the daily cron; until then it can't sign in
    if (user.demo && user.demo.isDemo && user.demo.expiresAt && user.demo.expiresAt < new Date()) {
      return res.redirect('/demo?expired=1');
    }

    // Check password
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.render('auth/login', {
        title: 'Login',
        error: 'Invalid email or password'
      });
    }

    // Update last login
    user.lastLogin = new Date();
    await user.save();

    // Create session
    req.session.user = user.toSafeObject();
    const back = req.session.returnTo === '/proposal' && ['rep', 'admin'].includes(user.role);
    delete req.session.returnTo;

    res.redirect(back ? '/proposal' : req.session.user.isDemo ? '/owners' : '/dashboard');
  } catch (error) {
    console.error('Login error:', error);
    res.render('auth/login', {
      title: 'Login',
      error: 'An error occurred. Please try again.'
    });
  }
});

// One-time "set your password" link from the welcome email (see routes/provision.js)
const { findByToken, clearSetupLink } = require('../services/setupLinks');

function renderSetPassword(res, status, opts) {
  return res.status(status).render('auth/set-password', {
    title: 'Set your password', error: null, invalid: false, email: '', token: '', ...opts
  });
}

router.get('/set-password/:token', async (req, res) => {
  try {
    const user = await findByToken(User, req.params.token);
    if (!user) return renderSetPassword(res, 410, { invalid: true });
    return renderSetPassword(res, 200, { email: user.email, token: req.params.token });
  } catch (err) {
    console.error('Set-password page error:', err);
    return renderSetPassword(res, 500, { invalid: true });
  }
});

router.post('/set-password/:token', async (req, res) => {
  const token = req.params.token;
  try {
    const user = await findByToken(User, token);
    if (!user) return renderSetPassword(res, 410, { invalid: true });

    const password = String(req.body.password || '');
    const confirm = String(req.body.confirmPassword || '');
    if (password.length < 8) return renderSetPassword(res, 400, { email: user.email, token, error: 'Password must be at least 8 characters.' });
    if (password !== confirm) return renderSetPassword(res, 400, { email: user.email, token, error: 'Passwords do not match.' });

    user.passwordHash = password; // hashed by the pre-save hook
    clearSetupLink(user);
    user.lastLogin = new Date();
    await user.save();

    req.session.user = user.toSafeObject();
    return res.redirect('/dashboard');
  } catch (err) {
    console.error('Set-password error:', err);
    return renderSetPassword(res, 500, { token, error: 'Something went wrong. Please try again.' });
  }
});

// Public sign-up is turned off: client accounts are created by an admin.
// Set ALLOW_PUBLIC_SIGNUP=true to turn it back on.
const signupEnabled = () => process.env.ALLOW_PUBLIC_SIGNUP === 'true';
router.use('/signup', (req, res, next) => {
  if (!signupEnabled()) return res.redirect('/login');
  next();
});

// GET /signup
router.get('/signup', requireGuest, (req, res) => {
  res.render('auth/signup', {
    title: 'Sign Up',
    error: null
  });
});

// POST /signup
router.post('/signup', requireGuest, async (req, res) => {
  try {
    const { name, email, password, confirmPassword } = req.body;

    // Validate input
    if (!name || !email || !password || !confirmPassword) {
      return res.render('auth/signup', {
        title: 'Sign Up',
        error: 'All fields are required'
      });
    }

    if (password !== confirmPassword) {
      return res.render('auth/signup', {
        title: 'Sign Up',
        error: 'Passwords do not match'
      });
    }

    if (password.length < 8) {
      return res.render('auth/signup', {
        title: 'Sign Up',
        error: 'Password must be at least 8 characters'
      });
    }

    // Check if email already exists
    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      return res.render('auth/signup', {
        title: 'Sign Up',
        error: 'Email already registered'
      });
    }

    // Create user (always as regular user - admins created via script)
    const user = new User({
      name,
      email: email.toLowerCase(),
      passwordHash: password, // Will be hashed by pre-save hook
      role: 'user'
    });

    await user.save();

    // Create session
    req.session.user = user.toSafeObject();
    
    res.redirect('/dashboard');
  } catch (error) {
    console.error('Signup error:', error);
    res.render('auth/signup', {
      title: 'Sign Up',
      error: 'An error occurred. Please try again.'
    });
  }
});

// GET /logout
router.get('/logout', async (req, res) => {
  const u = req.session.user;
  // Demo: the dealer's uploaded customers are deleted when they leave (the sample batch stays)
  if (u && u.isDemo) {
    try { await require('../services/demo').deleteUploads(u.id); } catch (e) { console.error('Demo logout cleanup failed:', e.message); }
  }
  req.session.destroy((err) => {
    if (err) {
      console.error('Logout error:', err);
    }
    res.redirect('/login');
  });
});

module.exports = router;

