/** POST /api/orders creates an order. */
export function createOrder(store, body) {
  const order = { id: store.length + 1, ...body };
  store.push(order);
  return order;
}
