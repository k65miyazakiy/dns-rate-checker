import { DNSTester } from './dns-tester';
import { DNSQuery } from './types';

async function testConnectivity() {
  const tester = new DNSTester();
  
  const servers = [
    { name: 'Cloudflare', address: '1.1.1.1' },
    { name: 'Google', address: '8.8.8.8' },
    { name: 'Quad9', address: '9.9.9.9' }
  ];

  for (const server of servers) {
    console.log(`\n=== ${server.name} (${server.address}) テスト ===`);
    
    const testCases = [
      { domain: 'google.com', type: 'A' },
      { domain: 'github.com', type: 'A' },
      { domain: 'google.com', type: 'AAAA' }
    ];

    for (const testCase of testCases) {
      const query: DNSQuery = {
        domain: testCase.domain,
        type: testCase.type,
        server: server.address,
        timestamp: Date.now()
      };

      try {
        console.log(`テスト中: ${testCase.domain} ${testCase.type}`);
        
        // Node.js標準APIでテスト
        const result1 = await tester.queryDNS(query, 10000);
        console.log(`標準API: ${result1.success ? '成功' : '失敗'} (${result1.responseTime}ms) - ${result1.error || result1.responseCode}`);
        
        // UDP直接通信でテスト
        const result2 = await tester.queryDNSRaw(query, 10000);
        console.log(`UDP直接: ${result2.success ? '成功' : '失敗'} (${result2.responseTime}ms) - ${result2.error || result2.responseCode} [rcode: ${result2.rcode}]`);
        
      } catch (error) {
        console.error(`エラー: ${error}`);
      }
      
      // 少し待機
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

if (require.main === module) {
  testConnectivity().catch(console.error);
}