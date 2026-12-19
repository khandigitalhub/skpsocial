'use strict';
// Seed reference data for SKP. Everything here is editable at runtime through the Admin panel.

const COUNTRIES = [
  ['BD', 'Bangladesh', '+880', ['Division', 'District', 'Upazila'], ['bn', 'en']],
  ['IN', 'India', '+91', ['State', 'District', 'City'], ['hi', 'en']],
  ['PK', 'Pakistan', '+92', ['Province', 'District', 'Tehsil'], ['ur', 'en']],
  ['NP', 'Nepal', '+977', ['Province', 'District', 'Municipality'], ['ne', 'en']],
  ['BT', 'Bhutan', '+975', ['Dzongkhag', 'Gewog', 'Village'], ['dz', 'en']],
  ['LK', 'Sri Lanka', '+94', ['Province', 'District', 'Divisional Secretariat'], ['si', 'en']],
  ['MV', 'Maldives', '+960', ['Atoll', 'Island', 'Ward'], ['dv', 'en']],
  ['AE', 'United Arab Emirates', '+971', ['Emirate', 'City', 'Community'], ['ar', 'en']],
  ['SA', 'Saudi Arabia', '+966', ['Region', 'City', 'District'], ['ar', 'en']],
  ['QA', 'Qatar', '+974', ['Municipality', 'Zone', 'District'], ['ar', 'en']],
  ['KW', 'Kuwait', '+965', ['Governorate', 'Area', 'Block'], ['ar', 'en']],
  ['OM', 'Oman', '+968', ['Governorate', 'Wilayat', 'Area'], ['ar', 'en']],
  ['BH', 'Bahrain', '+973', ['Governorate', 'City', 'Block'], ['ar', 'en']],
  ['MY', 'Malaysia', '+60', ['State', 'District', 'Area'], ['ms', 'en']],
  ['SG', 'Singapore', '+65', ['Region', 'Town', 'Planning Area'], ['en']],
  ['TH', 'Thailand', '+66', ['Province', 'District', 'Subdistrict'], ['th', 'en']],
  ['ID', 'Indonesia', '+62', ['Province', 'Regency', 'District'], ['id', 'en']],
  ['PH', 'Philippines', '+63', ['Region', 'Province', 'City / Barangay'], ['en', 'tl']],
  ['CN', 'China', '+86', ['Province', 'City', 'District'], ['zh', 'en']],
  ['JP', 'Japan', '+81', ['Prefecture', 'City', 'Ward'], ['ja', 'en']],
  ['KR', 'South Korea', '+82', ['Province', 'City', 'District'], ['ko', 'en']],
  ['GB', 'United Kingdom', '+44', ['Country', 'County', 'Town / Postcode area'], ['en']],
  ['US', 'United States', '+1', ['State', 'County', 'City'], ['en']],
  ['CA', 'Canada', '+1', ['Province', 'Region', 'City'], ['en', 'fr']],
  ['AU', 'Australia', '+61', ['State', 'Region', 'City'], ['en']],
  ['DE', 'Germany', '+49', ['State', 'District', 'City'], ['de', 'en']],
  ['FR', 'France', '+33', ['Region', 'Department', 'Commune'], ['fr', 'en']],
  ['IT', 'Italy', '+39', ['Region', 'Province', 'City'], ['it', 'en']],
  ['TR', 'Turkey', '+90', ['Region', 'Province', 'District'], ['tr', 'en']]
];

const BD_DIVISIONS = {
  'Dhaka': ['Dhaka', 'Gazipur', 'Narayanganj', 'Manikganj', 'Munshiganj', 'Narsingdi', 'Tangail', 'Kishoreganj', 'Faridpur', 'Gopalganj', 'Madaripur', 'Rajbari', 'Shariatpur'],
  'Chattogram': ['Chattogram', "Cox's Bazar", 'Cumilla', 'Brahmanbaria', 'Chandpur', 'Feni', 'Noakhali', 'Lakshmipur', 'Khagrachhari', 'Rangamati', 'Bandarban'],
  'Rajshahi': ['Rajshahi', 'Bogura', 'Pabna', 'Sirajganj', 'Natore', 'Naogaon', 'Nawabganj', 'Joypurhat'],
  'Khulna': ['Khulna', 'Jashore', 'Satkhira', 'Bagerhat', 'Kushtia', 'Chuadanga', 'Jhenaidah', 'Magura', 'Meherpur', 'Narail'],
  'Barishal': ['Barishal', 'Patuakhali', 'Bhola', 'Pirojpur', 'Barguna', 'Jhalokati'],
  'Sylhet': ['Sylhet', 'Moulvibazar', 'Habiganj', 'Sunamganj'],
  'Rangpur': ['Rangpur', 'Dinajpur', 'Nilphamari', 'Lalmonirhat', 'Kurigram', 'Thakurgaon', 'Panchagarh', 'Gaibandha'],
  'Mymensingh': ['Mymensingh', 'Jamalpur', 'Netrokona', 'Sherpur']
};

// Sample upazila lists; the rest can be imported from CSV in Admin → Locations.
const BD_UPAZILAS = {
  'Nilphamari': ['Nilphamari Sadar', 'Saidpur', 'Jaldhaka', 'Kishoreganj', 'Domar', 'Dimla'],
  'Dhaka': ['Savar', 'Dhamrai', 'Keraniganj', 'Nawabganj', 'Dohar'],
  'Chattogram': ['Anwara', 'Patiya', 'Sitakunda', 'Hathazari', 'Rangunia', 'Mirsharai', 'Sandwip'],
  'Rangpur': ['Rangpur Sadar', 'Badarganj', 'Gangachara', 'Kaunia', 'Mithapukur', 'Pirgachha', 'Pirganj', 'Taraganj'],
  'Khulna': ['Khulna Sadar', 'Batiaghata', 'Dacope', 'Dumuria', 'Dighalia', 'Koyra', 'Paikgachha', 'Phultala', 'Rupsha', 'Terokhada']
};

const COIN_PACKAGES = [
  ['Starter', 100, 0, 1, 0, 100],
  ['Standard', 500, 50, 5, 1, 200],
  ['Value', 1100, 150, 10, 2, 300],
  ['Pro', 2200, 400, 20, 3, 400],
  ['Mega', 6000, 1500, 50, 4, 500]
];

const GIFTS = [
  ['Rose', '🌹', 'basic', 10, 30, 1, 'static'],
  ['Heart', '❤️', 'basic', 20, 30, 2, 'static'],
  ['Ice Cream', '🍦', 'basic', 50, 30, 3, 'static'],
  ['Teddy Bear', '🧸', 'premium', 100, 30, 4, 'static'],
  ['Cake', '🎂', 'premium', 200, 30, 5, 'static'],
  ['Diamond Ring', '💎', 'premium', 500, 30, 6, 'static'],
  ['Sports Car', '🏎️', 'animated', 1000, 30, 7, 'animated'],
  ['Private Jet', '✈️', 'animated', 5000, 30, 8, 'animated'],
  ['Festival Star', '🌟', 'event', 300, 30, 9, 'animated']
];

const CREATOR_LEVELS = [
  ['New Creator', 0, 30, 1, 'Standard creator tools'],
  ['Bronze', 100, 28, 2, 'Higher revenue share + Bronze badge'],
  ['Silver', 500, 26, 3, 'Higher revenue share + Silver badge + priority support'],
  ['Gold', 2000, 24, 4, 'Higher revenue share + Gold badge + featured reels'],
  ['Platinum', 5000, 22, 5, 'Higher revenue share + Platinum badge + campaign priority'],
  ['Diamond', 15000, 20, 6, 'Highest revenue share + Diamond badge + dedicated manager']
];

// plan_group: male_service (Male service packages) | premium (general premium membership)
const MEMBERSHIP_PLANS = [
  ['Standard', 'male_service', 300, 3, 7, JSON.stringify({ freeMessages: 15, freeCallSeconds: 60, discountPercent: 0, coinMultiplier: 1 }), 'Male service package — 15 free messages/day, 60 free call seconds/day'],
  ['Silver', 'male_service', 900, 9, 30, JSON.stringify({ freeMessages: 40, freeCallSeconds: 180, discountPercent: 10, coinMultiplier: 1 }), 'Male service package — 40 free messages/day, 180 free call seconds/day, 10% off coin charges'],
  ['Premium', 'male_service', 1800, 18, 30, JSON.stringify({ freeMessages: 100, freeCallSeconds: 600, discountPercent: 20, coinMultiplier: 1 }), 'Male service package — 100 free messages/day, 600 free call seconds/day, 20% off'],
  ['Gold', 'male_service', 4500, 45, 90, JSON.stringify({ freeMessages: 300, freeCallSeconds: 1800, discountPercent: 30, coinMultiplier: 1 }), 'Male service package — 300 free messages/day, 1800 free call seconds/day, 30% off'],
  ['Free', 'premium', 0, 0, 30, JSON.stringify({ badge: 'Free', discountPercent: 0, featureAccess: ['basic'] }), 'Basic free membership'],
  ['Premium', 'premium', 1200, 12, 30, JSON.stringify({ badge: 'Premium', discountPercent: 10, featureAccess: ['basic', 'premium', 'priority_support'] }), 'Premium membership — Premium badge, 10% discount, priority support'],
  ['Gold', 'premium', 3000, 30, 90, JSON.stringify({ badge: 'Gold', discountPercent: 20, featureAccess: ['basic', 'premium', 'priority_support', 'exclusive_events'] }), 'Gold membership — Gold badge, 20% discount, exclusive events'],
  ['Gold Yearly', 'premium', 10000, 100, 365, JSON.stringify({ badge: 'Gold', discountPercent: 25, featureAccess: ['basic', 'premium', 'priority_support', 'exclusive_events'] }), 'Gold membership — 1 year, 25% discount']
];

// Server-authoritative game definitions. Chance-based games run in "points mode" by default
// (non-redeemable entertainment points); admin can adjust fees/rewards after legal review.
const GAMES = [
  ['spin', 'Spin Game', 'casino', 10, 18, JSON.stringify({ mode: 'points', segments: [{ label: '0', mult: 0, weight: 30 }, { label: '0.5x', mult: 0.5, weight: 25 }, { label: '1x', mult: 1, weight: 20 }, { label: '2x', mult: 2, weight: 15 }, { label: '3x', mult: 3, weight: 7 }, { label: '5x', mult: 5, weight: 3 }] }), 1, 'Spin the wheel — server-drawn outcome'],
  ['roulette', 'Roulette', 'casino', 20, 36, JSON.stringify({ mode: 'points', redPayout: 2, blackPayout: 2, greenPayout: 14 }), 1, 'European single-zero roulette — server-drawn outcome'],
  ['monopoly', 'Monopoly', 'board', 50, 120, JSON.stringify({ mode: 'points', rounds: 8, stepMin: 1, stepMax: 6, jackpotTile: 12 }), 1, 'Board-style dice game with server-controlled rewards'],
  ['crazy_time', 'Crazy Time', 'casino', 25, 45, JSON.stringify({ mode: 'points', multipliers: [{ label: 'Coin Flip', mult: 1.9, weight: 40 }, { label: 'Cash Hunt', mult: 2.4, weight: 25 }, { label: 'Pachinko', mult: 3.5, weight: 20 }, { label: 'Crazy Time', mult: 8, weight: 15 }] }), 1, 'Wheel + bonus round multipliers, drawn server-side'],
  ['roll', 'Roll Game', 'dice', 10, 18, JSON.stringify({ mode: 'points', target: 4, payoutMult: 1.8 }), 1, 'Roll a dice; beat the target to win'],
  ['puzzle', 'Puzzle', 'puzzle', 15, 22, JSON.stringify({ mode: 'points', gridSize: 3, timeLimitSec: 90 }), 1, 'Sliding tile puzzle — solved state validated server-side'],
  ['quiz', 'Quiz', 'quiz', 5, 15, JSON.stringify({ mode: 'points', questionsPerRound: 3, passMark: 2 }), 1, 'Trivia quiz — answers graded server-side'],
  ['arcade', 'Arcade Runner', 'arcade', 10, 20, JSON.stringify({ mode: 'points', targetScore: 60, maxTimeSec: 45 }), 1, 'Reaction runner — score validated by server rules'],
  ['arena_quiz', 'Multiplayer Arena Quiz', 'multiplayer', 20, 40, JSON.stringify({ mode: 'points', maxPlayers: 8, questionsPerRound: 5, roomCode: true }), 1, 'Real-time multiplayer room quiz, server-authoritative scoring']
];

const SHOP_CATEGORIES = [
  ['Women Fashion', null], ['Beauty & Care', null], ['Electronics', null], ['Home & Kitchen', null], ['Groceries', null], ['Accessories', null]
];
const SHOP_PRODUCTS = [
  ['Kurti — Handloom Cotton', 'Women Fashion', 'Handwoven cotton kurti with modern cut.', 1490, 25, '👗'],
  ['Hijab — Premium Chiffon', 'Women Fashion', 'Soft chiffon hijab, 4 colours available.', 590, 60, '🧕'],
  ['Skincare Gift Box', 'Beauty & Care', 'Cleanser, toner, serum and moisturizer set.', 2250, 15, '🧴'],
  ['Lipstick Set (5 shades)', 'Beauty & Care', 'Long-lasting matte lipstick set.', 980, 30, '💄'],
  ['Bluetooth Earbuds', 'Electronics', 'ANC earbuds with 30h battery case.', 3200, 20, '🎧'],
  ['Smart Fitness Watch', 'Electronics', 'Heart-rate, SpO2 and step tracking.', 2450, 18, '⌚'],
  ['Non-stick Cookware Set', 'Home & Kitchen', '5 piece non-stick cookware set.', 4100, 10, '🍳'],
  ['Organic Honey 500g', 'Groceries', 'Raw organic wild honey.', 780, 40, '🍯'],
  ['Embroidered Gift Box', 'Accessories', 'Handcrafted gift set for her.', 1650, 12, '🎁']
];

const MODERATION_RULES = [
  ['keyword', 'whatsapp', 'block', 0],
  ['keyword', 'telegram', 'block', 0],
  ['keyword', 'imo number', 'warn', 0],
  ['keyword', 'facebook id', 'warn', 0],
  ['keyword', 'instagram id', 'warn', 0],
  ['keyword', 'call me on', 'warn', 0],
  ['keyword', 'my number is', 'block', 0],
  ['keyword', 'gmail', 'warn', 0],
  ['keyword', 'click here', 'flag', 0],
  ['keyword', 'free money', 'flag', 0]
];

const TEXTS = {
  terms: 'SKP Terms of Service\n\n1. You must be at least 18 years old (or the minimum legal age in your country) to create an account.\n2. Members may not share phone numbers, email addresses, social platform handles, external links or QR codes inside SKP.\n3. Chat messages may contain text and emoji only. Images, videos, audio files, documents and external links are not allowed in chat.\n4. Coins are platform credits. Displayed USD equivalents are for reference only and are not withdrawable cash.\n5. Only verified female creators with approved KYC and face verification can request withdrawals.\n6. SKP may suspend or restrict accounts that violate these terms; you may appeal through in-app support.\n7. Chance-based games run in non-redeemable points mode unless legally approved for your country.',
  privacy: 'SKP Privacy Policy\n\nWe collect only what is needed to run your account: profile details, location (country / administrative location / address you provide), activity history, wallet transactions and verification records.\n\nYour full home address, phone number, email and KYC data are never shown publicly.\n\nHome address is shown only in your own profile and order delivery records.\n\nKYC identity data and face verification captures are stored encrypted and separately from public media.\n\nPrivate chats are not readable by admins except through a user report or an approved review request.\n\nYou can deactivate your account, or request deletion, from Settings.',
  help: 'SKP Help & Support\n\n- Account: register with your real name, username, email, gender, date of birth and country/location.\n- Coins: buy coins from the Buy Coins page. Manual payments are credited only after admin verification.\n- Messaging: text + emoji only. Paid messages deduct coins per the rate set by the platform.\n- Calls: audio and video calls are billed per second once the call is actually connected. Connection failure is never charged.\n- Creator earnings: gifts, paid messages, calls and live gifts earn a revenue share set by your creator level.\n- Withdrawals: only available to female creators with approved KYC and face verification.\n- Shopping: available to female accounts only.\n- Support: use Report / Help inside the app.',
  buy_coins_instructions: 'Choose a coin package. For manual payment methods (bKash / Nagad / bank transfer) send the exact amount to the account shown after creating the payment request, then submit the transaction reference. Coins are credited only after admin verification of the transaction.',
  kyc_instructions: 'Submit your legal name, date of birth, country and identity document details. Uploading a document photo is optional where not required. After that, complete the live face verification session using your camera — you will be asked to look straight ahead, turn slightly left/right and blink.'
};

module.exports = {
  COUNTRIES, BD_DIVISIONS, BD_UPAZILAS, COIN_PACKAGES, GIFTS, CREATOR_LEVELS,
  MEMBERSHIP_PLANS, GAMES, SHOP_CATEGORIES, SHOP_PRODUCTS, MODERATION_RULES, TEXTS
};
