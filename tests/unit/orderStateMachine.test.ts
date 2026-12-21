import { describe, it, expect } from 'vitest';
import { validateOrderTransition } from '../../src/orders/state-machine/orderStateMachine';

describe('Order State Machine', () => {
  it('allows legal transitions for authorized roles with succeeded payment', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        role: 'RESTAURANT',
        paymentStatus: 'SUCCEEDED',
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'ACCEPTED',
        to: 'READY',
        role: 'RESTAURANT',
        paymentStatus: 'SUCCEEDED',
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'READY',
        to: 'PICKED_UP',
        role: 'RIDER',
        paymentStatus: 'SUCCEEDED',
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'PICKED_UP',
        to: 'DELIVERED',
        role: 'RIDER',
        paymentStatus: 'SUCCEEDED',
      })
    ).not.toThrow();
  });

  it('blocks accepting an unpaid order', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        role: 'RESTAURANT',
        paymentStatus: 'PENDING',
      })
    ).toThrow(/payment/i);
  });

  it('blocks illegal jumps such as PLACED -> DELIVERED', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'DELIVERED',
        role: 'ADMIN',
        paymentStatus: 'SUCCEEDED',
      })
    ).toThrow(/Illegal/i);
  });

  it('allows customer cancellation only before acceptance', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'CANCELLED',
        role: 'CUSTOMER',
        paymentStatus: 'PENDING',
      })
    ).not.toThrow();

    expect(() =>
      validateOrderTransition({
        from: 'ACCEPTED',
        to: 'CANCELLED',
        role: 'CUSTOMER',
        paymentStatus: 'SUCCEEDED',
      })
    ).toThrow(/before it is accepted/i);
  });

  it('blocks cancellation after pickup even for admin', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PICKED_UP',
        to: 'CANCELLED',
        role: 'ADMIN',
        paymentStatus: 'SUCCEEDED',
      })
    ).toThrow(/Illegal/i);
  });

  it('enforces role permissions on transitions', () => {
    expect(() =>
      validateOrderTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        role: 'CUSTOMER',
        paymentStatus: 'SUCCEEDED',
      })
    ).toThrow(/Role CUSTOMER/i);

    expect(() =>
      validateOrderTransition({
        from: 'READY',
        to: 'PICKED_UP',
        role: 'RESTAURANT',
        paymentStatus: 'SUCCEEDED',
      })
    ).toThrow(/Role RESTAURANT/i);
  });
});
