/**
 * Evaluator-scale load test wrapper (100 riders, 300 orders).
 */
process.env.RIDERS = process.env.RIDERS ?? '100';
process.env.RESTAURANTS = process.env.RESTAURANTS ?? '10';
process.env.CUSTOMERS = process.env.CUSTOMERS ?? '60';
process.env.ORDERS = process.env.ORDERS ?? '300';
process.env.RIDER_CAPACITY = process.env.RIDER_CAPACITY ?? '3';

import './simulate';
