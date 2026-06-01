<?php
header('Content-Type: application/json');

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);

if ($path === '/api/health.php' || $path === '/api/health') {
    echo json_encode([
        'ok' => true,
        'runtime' => 'php',
        'database' => 'localStorage in browser'
    ]);
    exit;
}

echo json_encode([
    'ok' => true,
    'message' => 'Anisaw PHP backend placeholder. The current requested database is browser localStorage.'
]);
