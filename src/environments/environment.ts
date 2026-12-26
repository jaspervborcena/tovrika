// DEVELOPMENT ENVIRONMENT - Uses jasperpos-dev Firebase project

// Dynamic environment detection for web
let isProd = false;
let paypalConfig = {
  clientId: 'ASj0btqJ9ctHcaXO19btNq5AiAPcvMJ-V-xqq9atKiuiJ2uGQ0JoAHlCXWwM_m5_Zdmn9CQkYxQkiQGu',
  sandbox: true,
  apiUrl: '/paypal'
};

if (typeof window !== 'undefined' && window.location && window.location.hostname) {
  const host = window.location.hostname;
  if (host === 'app.pos.tovrika.com') {
    isProd = true;
    paypalConfig = {
      clientId: '', // Set your live client ID here or load dynamically
      sandbox: false,
      apiUrl: 'https://asia-east1-jasperpos-1dfd5.cloudfunctions.net'
    };
  }
}

export const environment = {
  production: isProd,
  version: '1.0.4',
  firebase: {
    apiKey: "AIzaSyABpbnPUjr16LnLU8WSJ1BmVvWy0tTmaI4",
    authDomain: "jasperpos-dev.firebaseapp.com",
    projectId: "jasperpos-dev",
    storageBucket: "jasperpos-dev.firebasestorage.app",
    messagingSenderId: "425012486350",
    appId: "1:425012486350:web:6a1289e238eb26fb36709f",
    measurementId: "G-5BLXC1688Z"
  },
  api: {
    baseUrl: "",
    ordersApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_orders_bq",
    directOrdersApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_orders_bq",
    salesSummaryApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_summary_bq",
    salesRevenueApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_revenue_bq",
    salesAdjustmentsApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_adjustments_bq",
    salesCustomersApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_sales_customers_bq",
    inventorySummaryApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_inventory_summary_bq",
    reconciliationSummaryApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_recon_summary_bq",
    reconciliationInvoiceDetailsApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/get_recon_invoice_details_bq",
    salesSummaryDetailsApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/salesSummaryDetailsProxy",
    salesSummaryOrderDetailsApi: "https://asia-east1-jasperpos-dev.cloudfunctions.net/salesSummaryOrderDetailsProxy",
    aiQueryApi: "/api/ai/query",
  },
  inventory: {
    reconciliationMode: 'recon' as 'legacy' | 'recon'
  },
  paypal: paypalConfig
  ,maya: {
    apiUrl: '/maya'
  }
};
