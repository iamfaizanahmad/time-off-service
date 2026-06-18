import { createMockHcm } from './mock-hcm';

const port = parseInt(process.env.MOCK_HCM_PORT ?? '4000', 10);
const { app, store } = createMockHcm();

// Seed a couple of balances for convenient manual exploration.
store.balances.set('emp-1::loc-1', 10);
store.balances.set('emp-2::loc-1', 5);

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Mock HCM listening on http://localhost:${port}`);
});
