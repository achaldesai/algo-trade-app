// Initialize Chart. Its size comes from #chart-container's CSS and its colours
// from the theme tokens, so it fits its panel and follows the theme toggle.
const chartContainer = document.getElementById('chart-container');
const chart = LightweightCharts.createChart(chartContainer, {
    width: chartContainer.clientWidth,
    height: chartContainer.clientHeight,
});

const candlestickSeries = chart.addCandlestickSeries({ borderVisible: false });

function applyChartTheme() {
    const css = getComputedStyle(document.documentElement);
    const color = (name) => css.getPropertyValue(name).trim();
    chart.applyOptions({
        layout: { background: { type: 'solid', color: color('--card-bg') }, textColor: color('--text-secondary') },
        grid: { vertLines: { color: color('--border') }, horzLines: { color: color('--border') } },
        rightPriceScale: { borderColor: color('--border') },
        timeScale: { borderColor: color('--border') },
    });
    candlestickSeries.applyOptions({
        upColor: color('--success'),
        downColor: color('--error'),
        wickUpColor: color('--success'),
        wickDownColor: color('--error'),
    });
}
applyChartTheme();
new MutationObserver(applyChartTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

// Follow the container's size, not just the window's.
new ResizeObserver(() => {
    chart.applyOptions({ width: chartContainer.clientWidth, height: chartContainer.clientHeight });
}).observe(chartContainer);

// Constants
const POLL_INTERVAL_MARKET = 1000;
const POLL_INTERVAL_PNL = 2000;
const POLL_INTERVAL_LOOP = 2000;
const POLL_INTERVAL_STATUS = 5000;
const POLL_INTERVAL_STRATEGY = 10000;

// Auth State Management
let pollIntervals = [];

function getAuthToken() {
    return sessionStorage.getItem('authToken') || '';
}

function setAuthToken(token, user) {
    if (token) {
        sessionStorage.setItem('authToken', token);
        if (user) sessionStorage.setItem('authUser', JSON.stringify(user));
    } else {
        sessionStorage.removeItem('authToken');
        sessionStorage.removeItem('authUser');
    }
}

/**
 * Fetch wrapper that automatically includes auth headers for protected endpoints.
 */
async function apiFetch(url, options = {}, requiresAuth = false) {
    const headers = { ...options.headers };

    if (requiresAuth) {
        const token = getAuthToken();
        if (!token) {
            return new Response(JSON.stringify({ success: false, error: 'Not authenticated' }), { status: 401 });
        }
        headers['Authorization'] = `Bearer ${token}`;
    }

    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(url, { ...options, headers });

    // Auto-logout on 401 if it's an authenticated route
    if (res.status === 401 && requiresAuth) {
        setAuthToken(null, null);
        stopDashboard();
        checkAuthState();
    }

    return res;
}

// UI Initialization
document.addEventListener('DOMContentLoaded', () => {
    // Auth UI switching logic
    const tabLogin = document.getElementById('tab-login');
    const tabRegister = document.getElementById('tab-register');
    const formLogin = document.getElementById('login-form');
    const formRegister = document.getElementById('register-form');
    const errorMsg = document.getElementById('auth-error-message');

    function switchTab(isLogin) {
        errorMsg.classList.add('hidden');
        if (isLogin) {
            tabLogin.classList.add('active');
            tabRegister.classList.remove('active');
            formLogin.classList.add('active');
            formRegister.classList.remove('active');
        } else {
            tabRegister.classList.add('active');
            tabLogin.classList.remove('active');
            formRegister.classList.add('active');
            formLogin.classList.remove('active');
        }
    }

    tabLogin.addEventListener('click', () => switchTab(true));
    tabRegister.addEventListener('click', () => switchTab(false));

    function showError(msg) {
        errorMsg.textContent = msg;
        errorMsg.classList.remove('hidden');
    }

    // Login Submission
    formLogin.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = formLogin.querySelector('button');
        btn.disabled = true;
        btn.textContent = 'Signing in...';

        try {
            const formData = new FormData(formLogin);
            const data = Object.fromEntries(formData);

            const res = await fetch('/api/users/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });

            const result = await res.json();
            if (result.success) {
                setAuthToken(result.data.token, result.data.user);
                checkAuthState();
            } else {
                showError(result.error || 'Invalid credentials');
            }
        } catch (_err) {
            showError('Failed to connect to server');
        } finally {
            btn.disabled = false;
            btn.textContent = 'Sign In';
        }
    });

    // Register Submission
    formRegister.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = formRegister.querySelector('button');
        btn.disabled = true;
        btn.textContent = 'Creating account...';

        try {
            const formData = new FormData(formRegister);
            const data = Object.fromEntries(formData);

            const res = await fetch('/api/users/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });

            const result = await res.json();
            if (result.success) {
                // Auto login after register
                const loginRes = await fetch('/api/users/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: data.username, password: data.password })
                });
                const loginResult = await loginRes.json();
                if (loginResult.success) {
                    setAuthToken(loginResult.data.token, loginResult.data.user);
                    checkAuthState();
                } else {
                    switchTab(true);
                    showError('Account created! Please sign in.');
                }
            } else {
                showError(result.error || 'Registration failed');
            }
        } catch (_err) {
            showError('Failed to connect to server');
        } finally {
            btn.disabled = false;
            btn.textContent = 'Create Account';
        }
    });

    // Logout Handler
    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', () => {
            setAuthToken(null, null);
            stopDashboard();
            checkAuthState();
        });
    }

    checkAuthState();
});

function checkAuthState() {
    const authWrapper = document.getElementById('auth-container');
    const mainContainer = document.getElementById('main-container');
    const token = getAuthToken();

    if (token) {
        authWrapper.classList.add('hidden');
        mainContainer.classList.remove('hidden');

        const userStr = sessionStorage.getItem('authUser');
        if (userStr) {
            const user = JSON.parse(userStr);
            const badge = document.getElementById('current-user-badge');
            if (badge) {
                badge.textContent = `${user.username} (${user.role})`;
                badge.classList.remove('hidden');
            }
        }

        startDashboard();
    } else {
        authWrapper.classList.remove('hidden');
        mainContainer.classList.add('hidden');
        const badge = document.getElementById('current-user-badge');
        if (badge) badge.classList.add('hidden');
    }
}

// Polling Functions
async function updateStatus() {
    try {
        // Check Angel One (Data)
        const angelRes = await apiFetch('/api/auth/angelone/status', {}, true);
        const angelData = await angelRes.json();
        const angelEl = document.getElementById('angel-status');
        if (angelData.authenticated && angelData.tickerConnected !== false) {
            angelEl.textContent = 'CONNECTED';
            angelEl.className = 'status-value connected';
        } else if (angelData.authenticated) {
            angelEl.textContent = 'CONNECTING...';
            angelEl.className = 'status-value pending';
        } else {
            angelEl.textContent = 'DISCONNECTED';
            angelEl.className = 'status-value disconnected';
        }

        // Check Zerodha (Execution)
        const zerodhaRes = await apiFetch('/api/auth/zerodha/status', {}, true);
        const zerodhaData = await zerodhaRes.json();
        const zerodhaEl = document.getElementById('zerodha-status');
        if (zerodhaData.authenticated) {
            zerodhaEl.textContent = 'CONNECTED';
            zerodhaEl.className = 'status-value connected';
        } else {
            zerodhaEl.textContent = 'DISCONNECTED';
            zerodhaEl.className = 'status-value disconnected';
        }

    } catch (error) {
        console.error('Failed to fetch status:', error);
    }
}

// System Health Monitoring
async function updateSystemHealth() {
    try {
        const res = await apiFetch('/api/admin/health', {}, true);

        // An unhealthy system answers 503 *with* a full report; only a 503
        // without one (e.g. admin not configured) means health is unavailable.
        const health = res.ok || res.status === 503 ? await res.json().catch(() => null) : null;
        if (!health || !Array.isArray(health.components)) {
            const dot = document.getElementById('health-dot');
            const status = document.getElementById('health-status');
            dot.className = 'health-dot unhealthy';
            status.className = 'status-value disconnected';
            if (res.status === 401 || res.status === 403) {
                status.textContent = 'Forbidden';
            } else if (res.status === 503) {
                status.textContent = 'Health unavailable';
            } else {
                status.textContent = `Error ${res.status}`;
            }
            return;
        }

        const dot = document.getElementById('health-dot');
        const status = document.getElementById('health-status');
        const healthChip = document.getElementById('health-chip');

        // Update dot color
        dot.className = `health-dot ${health.status}`;

        // Update status text
        if (health.status === 'healthy') {
            status.textContent = 'All Systems OK';
            status.className = 'status-value connected';
        } else if (health.status === 'degraded') {
            const degradedComponents = health.components
                .filter(c => c.status !== 'healthy')
                .map(c => c.name)
                .join(', ');
            status.textContent = `Degraded: ${degradedComponents}`;
            status.className = 'status-value pending';
        } else {
            const failing = health.components
                .filter(c => c.status === 'unhealthy')
                .map(c => (c.message ? `${c.name} (${c.message})` : c.name))
                .join(', ');
            status.textContent = failing ? `Unhealthy: ${failing}` : 'Unhealthy';
            status.className = 'status-value disconnected';
        }

        // Update market status
        const marketEl = document.getElementById('market-status');
        if (health.marketOpen) {
            marketEl.textContent = 'OPEN';
            marketEl.className = 'status-value connected';
        } else {
            marketEl.textContent = 'CLOSED';
            marketEl.className = 'status-value disconnected';
        }

        // Update uptime
        if (health.uptime) {
            const hours = Math.floor(health.uptime / 3600);
            const mins = Math.floor((health.uptime % 3600) / 60);
            // Process memory (RSS); the heap figure is against V8's limit.
            const mem = health.memory && health.memory.rssMB !== undefined ? health.memory : null;
            // Details live in the chip's tooltip so the status strip stays on one line.
            healthChip.title = [
                'Service health',
                `Uptime: ${hours}h ${mins}m`,
                mem ? `Memory: ${mem.rssMB} MB (heap ${mem.heapUsedMB} of ${mem.heapLimitMB} MB, ${mem.heapPercentOfLimit}% of limit)` : '',
            ].filter(Boolean).join('\n');
        }
    } catch (error) {
        console.error('Failed to fetch system health:', error);
    }
}

async function updateStrategies() {
    try {
        const res = await apiFetch('/api/strategies', {}, true);
        const data = await res.json();
        const list = document.getElementById('strategies-list');

        list.innerHTML = data.data.map(s => `
            <div class="strategy-card">
                <h3>${s.name}</h3>
                <p>${s.description}</p>
                <small>ID: ${s.id}</small>
            </div>
        `).join('');
    } catch (error) {
        console.error('Failed to fetch strategies:', error);
    }
}

async function updateMarketData() {
    try {
        // Ideally this should be a WebSocket, but for now we poll the snapshot
        // Note: The current API returns a snapshot, but we need history for candles.
        // For this demo, we'll just plot the current tick as a candle update if available.
        const res = await apiFetch('/api/market-data', {}, true);
        const data = await res.json();

        // Mock data for demonstration if empty
        // In a real app, we'd fetch historical candles first
        if (data.data && data.data.ticks.length > 0) {
            const tick = data.data.ticks[0]; // Just taking first symbol for now

            // Update chart (mocking open/high/low from last price for demo)
            // Real implementation needs OHLCV aggregation on backend
            const time = Math.floor(new Date(tick.timestamp).getTime() / 1000);
            candlestickSeries.update({
                time: time,
                open: tick.price,
                high: tick.price,
                low: tick.price,
                close: tick.price,
            });
        }
    } catch (error) {
        console.error('Failed to fetch market data:', error);
    }
}

async function updateReconciliationStatus() {
    try {
        const res = await apiFetch('/api/reconciliation/status', {}, true);
        const data = await res.json();

        const statusEl = document.getElementById('recon-status');
        const sectionEl = document.getElementById('recon-section');
        const listEl = document.getElementById('recon-list');

        if (data.hasDiscrepancies) {
            statusEl.textContent = 'DISCREPANCY';
            statusEl.className = 'status-value disconnected'; // Reuse disconnected style for error
            sectionEl.classList.remove('hidden');

            listEl.innerHTML = data.discrepancies.map(d => `
                <div class="recon-item">
                    <span class="symbol">${d.symbol}</span>
                    <div class="recon-details">
                        <span>Local: ${d.localQuantity}</span>
                        <span>Broker: ${d.brokerQuantity}</span>
                        <span>Diff: ${d.difference}</span>
                    </div>
                    <div class="actions">
                        <span class="recon-action">${d.action}</span>
                        <button class="btn btn-warning btn-sm" onclick="syncSymbol('${d.symbol}')">Sync</button>
                    </div>
                </div>
            `).join('');

        } else {
            statusEl.textContent = 'SYNCED';
            statusEl.className = 'status-value connected';
            sectionEl.classList.add('hidden');
        }
    } catch (error) {
        console.error('Failed to fetch reconciliation status:', error);
    }
}

// Global function for the sync button in the list
window.syncSymbol = async (symbol) => {
    try {
        await apiFetch(`/api/reconciliation/sync/${symbol}`, { method: 'POST' }, true);
        await updateReconciliationStatus();
    } catch (_err) {
        alert('Failed to sync ' + symbol);
    }
};

const reconSyncBtn = document.getElementById('recon-sync-btn');
if (reconSyncBtn) {
    reconSyncBtn.addEventListener('click', async () => {
        try {
            await apiFetch('/api/reconciliation/run', { method: 'POST' }, true);
            await updateReconciliationStatus();
            alert('Reconciliation run triggered');
        } catch (_err) {
            alert('Failed to trigger reconciliation');
        }
    });
}

// Dashboard Lifecycle
function startDashboard() {
    // Clear any existing intervals
    stopDashboard();

    // Initial calls
    updateStatus();
    updateStrategies();
    updateMarketData();
    updateLoopStatus();
    updateReconciliationStatus();
    updateDailyPnL();
    updateSystemHealth();
    loadSettings();
    updateNotificationStatus();

    // Start Polling
    pollIntervals.push(setInterval(updateStatus, POLL_INTERVAL_STATUS));
    pollIntervals.push(setInterval(updateStrategies, POLL_INTERVAL_STRATEGY));
    pollIntervals.push(setInterval(updateMarketData, POLL_INTERVAL_MARKET));
    pollIntervals.push(setInterval(updateLoopStatus, POLL_INTERVAL_LOOP));
    pollIntervals.push(setInterval(updateReconciliationStatus, POLL_INTERVAL_STATUS));
    pollIntervals.push(setInterval(updateDailyPnL, POLL_INTERVAL_PNL));
    pollIntervals.push(setInterval(updateSystemHealth, POLL_INTERVAL_STATUS));
}

function stopDashboard() {
    pollIntervals.forEach(clearInterval);
    pollIntervals = [];
}

// P&L Functions
async function updateDailyPnL() {
    try {
        const [pnlRes, stopLossRes] = await Promise.all([
            apiFetch('/api/pnl/positions', {}, true),
            apiFetch('/api/stop-loss', {}, true)
        ]);

        const pnlData = await pnlRes.json();
        // Stop loss fetch might fail if unauthorized, handle gracefully
        let stopLosses = new Map();

        if (stopLossRes.ok) {
            const stopLossData = await stopLossRes.json();
            if (stopLossData.success && stopLossData.data.stopLosses) {
                stopLossData.data.stopLosses.forEach(sl => {
                    stopLosses.set(sl.symbol, sl);
                });
            }
        }

        // Fetch daily summary for realized P&L
        const dailyRes = await apiFetch('/api/pnl/daily', {}, true);
        const dailyData = await dailyRes.json();

        if (dailyData.success) {
            const summary = dailyData.data.summary;

            // Update P&L cards
            updatePnLValue('realized-pnl', summary.realizedPnL);
            updatePnLValue('unrealized-pnl', summary.unrealizedPnL);
            updatePnLValue('total-pnl', summary.totalPnL);

            // The number the daily loss limit acts on
            updatePnLValue('daily-pnl', summary.dailyPnL);
            const limitNote = document.getElementById('daily-pnl-note');
            limitNote.textContent = summary.circuitBroken
                ? 'Loss limit hit: trading halted until midnight IST'
                : `Trading halts at ${formatCurrency(-summary.maxDailyLoss)}`;
            limitNote.classList.toggle('loss', summary.circuitBroken);

            document.getElementById('trade-count').textContent = summary.tradeCount;
            document.getElementById('pnl-date').textContent = dailyData.data.date;
        }

        // Update positions table
        if (pnlData.success) {
            updatePositionsTable(pnlData.data.positions, stopLosses);
            document.getElementById('positions-count').textContent =
                `${pnlData.data.totals.positionCount} position${pnlData.data.totals.positionCount !== 1 ? 's' : ''}`;
        }
    } catch (error) {
        console.error('Failed to fetch P&L data:', error);
    }
}

function updatePnLValue(elementId, value) {
    const el = document.getElementById(elementId);
    const formatted = formatCurrency(value);
    el.textContent = formatted;

    el.classList.remove('profit', 'loss', 'neutral');
    if (value > 0) {
        el.classList.add('profit');
    } else if (value < 0) {
        el.classList.add('loss');
    } else {
        el.classList.add('neutral');
    }
}

function formatCurrency(value) {
    const prefix = value >= 0 ? '₹' : '-₹';
    return prefix + Math.abs(value).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

function updatePositionsTable(positions, stopLosses) {
    const tbody = document.getElementById('positions-tbody');

    if (!positions || positions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No open positions</td></tr>';
        return;
    }

    tbody.innerHTML = positions.map(pos => {
        const pnlClass = pos.unrealizedPnl > 0 ? 'profit' : pos.unrealizedPnl < 0 ? 'loss' : 'neutral';
        const pnlPercentClass = pos.unrealizedPnlPercent > 0 ? 'profit' : pos.unrealizedPnlPercent < 0 ? 'loss' : 'neutral';

        // Get stop-loss for this position
        const sl = stopLosses.get(pos.symbol);
        let stopLossHtml = '<span class="neutral">—</span>';

        if (sl) {
            const isTrailing = sl.type === 'TRAILING';
            const badgeClass = isTrailing ? 'stop-loss-badge trailing' : 'stop-loss-badge';
            stopLossHtml = `<span class="${badgeClass}">₹${sl.stopLossPrice.toFixed(2)}</span>`;
        }

        return `
            <tr>
                <td class="symbol">${pos.symbol}</td>
                <td>${pos.quantity}</td>
                <td>₹${pos.entryPrice.toFixed(2)}</td>
                <td>₹${pos.currentPrice.toFixed(2)}</td>
                <td class="${pnlClass}">${formatCurrency(pos.unrealizedPnl)}</td>
                <td class="${pnlPercentClass}">${pos.unrealizedPnlPercent >= 0 ? '+' : ''}${pos.unrealizedPnlPercent.toFixed(2)}%</td>
                <td>${stopLossHtml}</td>
            </tr>
        `;
    }).join('');
}

// Settings Logic
async function loadSettings() {
    try {
        const res = await apiFetch('/api/settings', {}, true);

        if (!res.ok) {
            console.warn('Failed to load settings (auth required):', res.status);
            return;
        }

        const settings = await res.json();

        document.getElementById('maxDailyLoss').value = settings.maxDailyLoss;
        document.getElementById('maxDailyLossPercent').value = settings.maxDailyLossPercent;
        document.getElementById('stopLossPercent').value = settings.stopLossPercent;
        document.getElementById('maxOpenPositions').value = settings.maxOpenPositions;
        document.getElementById('maxPositionSize').value = settings.maxPositionSize;
    } catch (error) {
        console.error('Failed to load settings:', error);
    }
}

document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();

    const formData = new FormData(e.target);
    const rawData = Object.fromEntries(formData.entries());

    // Convert string values to numbers for the API
    const data = {
        maxDailyLoss: Number(rawData.maxDailyLoss),
        maxDailyLossPercent: Number(rawData.maxDailyLossPercent),
        stopLossPercent: Number(rawData.stopLossPercent),
        maxOpenPositions: Number(rawData.maxOpenPositions),
        maxPositionSize: Number(rawData.maxPositionSize)
    };

    try {
        const res = await apiFetch('/api/settings', {
            method: 'POST',
            body: JSON.stringify(data)
        }, true);

        if (res.ok) {
            alert('Settings saved successfully');
            loadSettings(); // Reload to confirm
        } else {
            const err = await res.json();
            alert('Failed to save settings: ' + err.message);
        }
    } catch (_error) {
        alert('Error saving settings');
    }
});

document.getElementById('reset-settings-btn').addEventListener('click', async () => {
    if (!confirm('Reset all risk settings to defaults?')) return;

    try {
        await apiFetch('/api/settings/reset', { method: 'POST' }, true);
        loadSettings();
        alert('Settings reset to defaults');
    } catch (_error) {
        alert('Failed to reset settings');
    }
});

// Initial Load occurs in startDashboard()
// Control Logic
const toggleBtn = document.getElementById('toggle-loop-btn');
const panicBtn = document.getElementById('panic-sell-btn');

async function updateLoopStatus() {
    try {
        // Check status (authenticated if key present)
        const res = await apiFetch('/api/control/status', {}, true);
        if (!res.ok) return; // Silent fail if auth required and missing

        const data = await res.json();

        if (data.running) {
            toggleBtn.textContent = 'STOP TRADING';
            toggleBtn.className = 'btn btn-danger';
        } else {
            toggleBtn.textContent = 'START TRADING';
            toggleBtn.className = 'btn btn-success';
        }
    } catch (error) {
        console.error('Failed to fetch loop status:', error);
    }
}

toggleBtn.addEventListener('click', async () => {
    const isRunning = toggleBtn.textContent.includes('STOP');
    const endpoint = isRunning ? '/api/control/stop' : '/api/control/start';

    try {
        const res = await apiFetch(endpoint, { method: 'POST' }, true);

        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            if (res.status === 401 || res.status === 403 || res.status === 503) {
                alert('Admin access required. Log in with an ADMIN account to start or stop trading.');
            } else {
                alert(`Failed to toggle trading: ${data.message || res.statusText}`);
            }
            return;
        }

        await updateLoopStatus();
    } catch (_error) {
        alert('Failed to toggle trading loop');
    }
});

panicBtn.addEventListener('click', async () => {
    const confirmation = prompt("⚠️ CRITICAL ACTION ⚠️\n\nThis will immediately SELL ALL open positions.\n\nTo confirm, type: PANIC-CONFIRM");

    if (confirmation !== "PANIC-CONFIRM") {
        if (confirmation !== null) alert("Incorrect confirmation code. Action cancelled.");
        return;
    }

    try {
        const res = await apiFetch('/api/control/panic-sell', {
            method: 'POST',
            body: JSON.stringify({ confirmToken: confirmation })
        }, true);

        const data = await res.json();

        // 207 = some positions could not be closed: still res.ok, so check success.
        if (res.ok && data.success) {
            alert(`✅ ${data.message}`);
        } else if (res.ok) {
            const failed = Object.values(data.data.users || {})
                .flatMap((u) => (u.failures || []).map((f) => `${f.symbol}: ${f.error}`).concat(u.error ? [u.error] : []));
            alert(`⚠️ ${data.message}\n\nNot closed:\n${failed.join('\n')}\n\nCheck your broker and close these by hand.`);
        } else {
            alert(`Failed: ${data.message}`);
        }
        await updateLoopStatus();
    } catch (_error) {
        alert('Failed to execute panic sell');
    }
});

// Notification Functions
async function updateNotificationStatus() {
    try {
        const res = await apiFetch('/api/notifications/status', {}, true);
        const data = await res.json();

        const statusEl = document.getElementById('notification-status');
        const testBtn = document.getElementById('test-notification-btn');

        if (data.configured) {
            statusEl.textContent = 'CONFIGURED';
            statusEl.className = 'status-value connected';
            testBtn.disabled = false;
        } else {
            statusEl.textContent = 'NOT CONFIGURED';
            statusEl.className = 'status-value disconnected';
            testBtn.disabled = true;
        }
    } catch (error) {
        console.error('Failed to fetch notification status:', error);
    }
}

const testNotificationBtn = document.getElementById('test-notification-btn');
if (testNotificationBtn) {
    testNotificationBtn.addEventListener('click', async () => {
        const resultEl = document.getElementById('notification-result');

        testNotificationBtn.disabled = true;
        testNotificationBtn.textContent = 'Sending...';

        try {
            const res = await apiFetch('/api/notifications/test', { method: 'POST' }, true);
            const data = await res.json();

            resultEl.classList.remove('hidden');

            if (data.success) {
                resultEl.className = 'notification-result success';
                resultEl.textContent = '✅ ' + data.message;
            } else {
                resultEl.className = 'notification-result error';
                resultEl.textContent = '❌ ' + data.message;
            }

            // Hide result after 5 seconds
            setTimeout(() => {
                resultEl.classList.add('hidden');
            }, 5000);
        } catch (_error) {
            resultEl.classList.remove('hidden');
            resultEl.className = 'notification-result error';
            resultEl.textContent = '❌ Failed to send test notification';
        } finally {
            testNotificationBtn.disabled = false;
            testNotificationBtn.textContent = '🧪 Send Test Notification';
        }
    });
}

// Initial notification status check occurs in startDashboard()
