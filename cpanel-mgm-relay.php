<?php
/**
 * Vitel MGM Pay relay for cPanel shared hosting.
 * Upload this single file to an HTTPS-only cPanel location and protect it with a
 * long random bearer secret shared only with Vercel. MGM credentials belong here,
 * not in the Vercel source tree or browser. Sandbox is the safe default.
 */

$config = [
    // Replace each placeholder in cPanel. Never commit real values to Git.
    'relay_token'    => 'REPLACE_WITH_A_LONG_RANDOM_SHARED_BEARER_SECRET',
    'environment'    => 'sandbox', // Keep sandbox until MGM issues production credentials.
    'merchant_no'    => 'REPLACE_WITH_MGM_MERCHANT_NUMBER',
    'app_id'         => 'REPLACE_WITH_MGM_APP_ID',
    'collection_key' => 'REPLACE_WITH_MGM_COLLECTION_KEY',
    'payout_key'     => 'REPLACE_WITH_MGM_PAYOUT_KEY',
    // Set to your Vitel public hostname(s); no scheme, path, or wildcard.
    'callback_hosts' => ['REPLACE_WITH_VITEL_HOSTNAME'],
    'timeout_seconds'=> 25,
];

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

function respond($status, $body) {
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}
function relay_base_ready($c) {
    foreach (['relay_token','merchant_no','app_id'] as $k) {
        if (!isset($c[$k]) || $c[$k] === '' || strpos($c[$k], 'REPLACE_WITH_') === 0) return false;
    }
    if (empty($c['callback_hosts']) || !is_array($c['callback_hosts'])) return false;
    foreach ($c['callback_hosts'] as $host) {
        if (!is_string($host) || $host === '' || strpos($host, 'REPLACE_WITH_') === 0) return false;
    }
    return isset($c['environment']) && in_array($c['environment'], ['sandbox','production'], true);
}
function secret_ready($secret) {
    return is_string($secret) && $secret !== '' && strpos($secret, 'REPLACE_WITH_') !== 0;
}
function api_base($c) {
    return $c['environment'] === 'production' ? 'https://api.mgm-pay.com' : 'https://api.mgm-paysandbox.com';
}
function constant_equals($a, $b) {
    if (!is_string($a) || !is_string($b) || strlen($a) !== strlen($b)) return false;
    return function_exists('hash_equals') ? hash_equals($a, $b) : $a === $b;
}
function is_allowed_callback($url, $hosts) {
    if (!is_string($url) || strlen($url) > 2048) return false;
    $p = parse_url($url);
    return is_array($p) && isset($p['scheme'], $p['host']) && strtolower($p['scheme']) === 'https'
        && in_array(strtolower($p['host']), array_map('strtolower', $hosts), true)
        && !isset($p['user']) && !isset($p['pass']);
}
function scalar_signature($data, $secret) {
    $flat = [];
    foreach ((array)$data as $k => $v) {
        if ($k === 'signature' || $v === null || $v === '' || is_array($v) || is_object($v) || is_bool($v)) continue;
        if ($k === 'amount' && is_numeric($v)) $v = number_format((float)$v, 2, '.', '');
        $flat[(string)$k] = (string)$v;
    }
    ksort($flat, SORT_STRING);
    $parts = [];
    foreach ($flat as $k => $v) $parts[] = $k . '=' . $v;
    return strtoupper(md5(implode('&', $parts) . '&key=' . $secret));
}
function verify_signature($data, $secret) {
    if (!is_array($data) || empty($data['signature'])) return false;
    return constant_equals(strtoupper((string)$data['signature']), scalar_signature($data, $secret));
}
function request_headers($c) {
    $nonce = substr(bin2hex(random_bytes(4)), 0, 8);
    return [
        'Content-Type: application/json',
        'ApiVersion: 1.0',
        'AppId: ' . $c['app_id'],
        'Noncestr: ' . $nonce,
        'Timestamp: ' . (string) round(microtime(true) * 1000),
    ];
}
function mgm_post($c, $path, $data, $secret) {
    $data['signature'] = scalar_signature($data, $secret);
    $payload = json_encode(['merchant_no' => $c['merchant_no'], 'data' => $data], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    if ($payload === false) return ['ok'=>false, 'error'=>'json_encode_failed'];
    $ch = curl_init(api_base($c) . $path);
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $payload,
        CURLOPT_HTTPHEADER => request_headers($c),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT => (int)$c['timeout_seconds'],
        CURLOPT_SSL_VERIFYPEER => true,
        CURLOPT_SSL_VERIFYHOST => 2,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
    ]);
    $raw = curl_exec($ch);
    $curlError = curl_error($ch);
    $httpCode = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if ($raw === false) return ['ok'=>false, 'ambiguous'=>true, 'error'=>'gateway_transport_error', 'detail'=>$curlError];
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) return ['ok'=>false, 'ambiguous'=>true, 'error'=>'invalid_gateway_json', 'http_status'=>$httpCode];
    $responseData = isset($decoded['data']) && is_array($decoded['data']) ? $decoded['data'] : $decoded;
    if (!isset($responseData['signature']) && isset($decoded['signature'])) $responseData['signature'] = $decoded['signature'];
    $hasSignature = isset($responseData['signature']) && $responseData['signature'] !== '';
    $responseVerified = !$hasSignature || verify_signature($responseData, $secret);
    if (!$responseVerified) return ['ok'=>false, 'error'=>'invalid_gateway_response_signature', 'http_status'=>$httpCode];
    if ($httpCode < 200 || $httpCode >= 300) return ['ok'=>false, 'error'=>'gateway_http_error', 'http_status'=>$httpCode, 'data'=>$responseData];
    return ['ok'=>true, 'http_status'=>$httpCode, 'response_verified'=>$responseVerified, 'data'=>$decoded];
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') respond(405, ['ok'=>false, 'error'=>'method_not_allowed']);
$contentLength = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($contentLength > 65536) respond(413, ['ok'=>false, 'error'=>'request_too_large']);
$auth = $_SERVER['HTTP_AUTHORIZATION'] ?? ($_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
if ($auth === '' && function_exists('getallheaders')) {
    foreach (getallheaders() as $headerName => $headerValue) {
        if (strtolower($headerName) === 'authorization') { $auth = $headerValue; break; }
    }
}
if (stripos($auth, 'Bearer ') !== 0 || !constant_equals(substr($auth, 7), (string)$config['relay_token'])) {
    respond(401, ['ok'=>false, 'error'=>'unauthorized']);
}
if (!relay_base_ready($config)) respond(503, ['ok'=>false, 'error'=>'relay_base_not_configured', 'environment'=>$config['environment']]);
$raw = file_get_contents('php://input');
$input = json_decode($raw, true);
if (!is_array($input) || empty($input['op'])) respond(400, ['ok'=>false, 'error'=>'invalid_json_or_operation']);
$op = (string)$input['op'];

if ($op === 'health') {
    $app = $input['app_base_url'] ?? '';
    $p = parse_url($app);
    if (!is_array($p) || empty($p['scheme']) || empty($p['host']) || strtolower($p['scheme']) !== 'https'
        || !in_array(strtolower($p['host']), array_map('strtolower', $config['callback_hosts']), true)) {
        respond(400, ['ok'=>false, 'error'=>'public_app_host_not_in_callback_allowlist']);
    }
    $depositReady = secret_ready($config['collection_key']);
    $payoutReady = secret_ready($config['payout_key']);
    respond(200, ['ok'=>true, 'configured'=>($depositReady || $payoutReady), 'deposit_configured'=>$depositReady, 'payout_configured'=>$payoutReady, 'environment'=>$config['environment']]);
}

if ($op === 'verify_callback') {
    $flow = $input['flow'] ?? '';
    $payload = $input['payload'] ?? null;
    if (!in_array($flow, ['deposit','payout'], true) || !is_array($payload)) respond(400, ['ok'=>false, 'error'=>'invalid_callback_payload']);
    $data = isset($payload['data']) && is_array($payload['data']) ? $payload['data'] : $payload;
    if (!isset($data['signature']) && isset($payload['signature'])) $data['signature'] = $payload['signature'];
    $secret = $flow === 'deposit' ? $config['collection_key'] : $config['payout_key'];
    if (!secret_ready($secret)) respond(503, ['ok'=>false, 'error'=>'callback_signing_key_not_configured']);
    respond(200, ['ok'=>true, 'verified'=>verify_signature($data, $secret)]);
}

$banks = ['20009','20012','20013','20026','20036','20039','20040','20043','20045','20047','20051','20053','20055','20063','20065','20066','20068','20069','20073','20074','20075','20076','20079','20080','20081','20082','20083','20086','20087'];
$secret = null;
$path = null;
$data = [];
if ($op === 'create_deposit') {
    $order = (string)($input['order_id'] ?? '');
    $amount = number_format((float)($input['amount'] ?? 0), 2, '.', '');
    $notify = $input['notification_url'] ?? '';
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $order) || (float)$amount <= 0 || !is_allowed_callback($notify, $config['callback_hosts'])) respond(400, ['ok'=>false, 'error'=>'invalid_deposit_parameters']);
    $secret = $config['collection_key']; $path = '/api/pay/payment';
    $data = ['country'=>'NG', 'currency'=>'NGN', 'payment_method_id'=>'BANK_CARD', 'payment_method_flow'=>'REDIRECT', 'order_id'=>$order, 'amount'=>$amount, 'notification_url'=>$notify];
    if (!empty($input['success_redirect_url'])) {
        if (!is_allowed_callback($input['success_redirect_url'], $config['callback_hosts'])) respond(400, ['ok'=>false, 'error'=>'invalid_redirect_url']);
        $data['success_redirect_url'] = $input['success_redirect_url'];
    }
    $payer = [];
    if (!empty($input['payer_name'])) $payer['name'] = substr((string)$input['payer_name'], 0, 120);
    if (!empty($input['payer_email']) && filter_var($input['payer_email'], FILTER_VALIDATE_EMAIL)) $payer['email'] = substr((string)$input['payer_email'], 0, 160);
    if ($payer) $data['payer'] = $payer;
} elseif ($op === 'query_deposit') {
    $order = (string)($input['order_id'] ?? '');
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $order)) respond(400, ['ok'=>false, 'error'=>'invalid_order_id']);
    $secret = $config['collection_key']; $path = '/api/pay/queryPaymentOrder'; $data = ['order_id'=>$order];
} elseif ($op === 'create_payout') {
    $order = (string)($input['order_id'] ?? '');
    $amount = number_format((float)($input['amount'] ?? 0), 2, '.', '');
    $notify = $input['notification_url'] ?? '';
    $payeeIn = $input['payee'] ?? [];
    $bank = (string)($payeeIn['bank_code'] ?? '');
    $account = (string)($payeeIn['account'] ?? '');
    $name = trim((string)($payeeIn['name'] ?? ''));
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $order) || (float)$amount <= 0 || !is_allowed_callback($notify, $config['callback_hosts']) || !in_array($bank, $banks, true) || !preg_match('/^[0-9]{10}$/', $account) || $name === '') respond(400, ['ok'=>false, 'error'=>'invalid_payout_parameters']);
    $secret = $config['payout_key']; $path = '/api/settle/settlement';
    $data = ['country'=>'NG', 'currency'=>'NGN', 'order_id'=>$order, 'amount'=>$amount, 'notification_url'=>$notify, 'timestamp'=>(string)round(microtime(true) * 1000), 'payee'=>['name'=>substr($name,0,120), 'account'=>$account, 'account_type'=>'BANK', 'bank_code'=>$bank]];
} elseif ($op === 'query_payout') {
    $order = (string)($input['order_id'] ?? '');
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $order)) respond(400, ['ok'=>false, 'error'=>'invalid_order_id']);
    $secret = $config['payout_key']; $path = '/api/settle/querySettlementOrder'; $data = ['order_id'=>$order];
} else {
    respond(400, ['ok'=>false, 'error'=>'unsupported_operation']);
}

if (!secret_ready($secret)) respond(503, ['ok'=>false, 'error'=>'gateway_signing_key_not_configured']);
$result = mgm_post($config, $path, $data, $secret);
$status = !empty($result['ok']) ? 200 : (!empty($result['ambiguous']) ? 504 : 502);
respond($status, $result);
