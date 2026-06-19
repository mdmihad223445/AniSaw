<?php
header('Content-Type: application/json');

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);

if ($path === '/api/health.php' || $path === '/api/health') {
    echo json_encode([
        'ok' => true,
        'runtime' => 'php',
        'database' => 'Turso (libSQL) - managed by Node server'
    ]);
    exit;
}

echo json_encode([
    'ok' => true,
    'message' => 'Anisaw PHP backend placeholder. The real backend is the Node server, which talks to Turso (libSQL).'
]);
