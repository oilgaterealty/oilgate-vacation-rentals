import { handlePaypalCaptureOrder } from '../_shared/paypal-capture.ts';
export { handlePaypalCaptureOrder, type PaypalCaptureOrderDeps } from '../_shared/paypal-capture.ts';

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handlePaypalCaptureOrder(req));
}
