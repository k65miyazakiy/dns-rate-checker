import * as dns from 'dns';
import * as dgram from 'dgram';
import * as dnsPacket from 'dns-packet';
import { promisify } from 'util';
import { DNSQuery, DNSResponse } from './types';

export class DNSTester {
  private resolveA = promisify(dns.resolve4);
  private resolveAAAA = promisify(dns.resolve6);
  private resolveTXT = promisify(dns.resolveTxt);
  private resolveMX = promisify(dns.resolveMx);

  async queryDNS(query: DNSQuery, timeoutMs: number = 5000): Promise<DNSResponse> {
    const startTime = Date.now();
    
    try {
      await this.performQuery(query, timeoutMs);
      const responseTime = Date.now() - startTime;
      
      return {
        query,
        success: true,
        responseTime,
        responseCode: 'NOERROR'
      };
    } catch (error) {
      const responseTime = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);
      
      return {
        query,
        success: false,
        responseTime,
        error: errorMessage,
        responseCode: this.getErrorCode(errorMessage)
      };
    }
  }

  private async performQuery(query: DNSQuery, timeoutMs: number): Promise<any> {
    const originalServers = dns.getServers();
    
    try {
      dns.setServers([query.server]);
      
      const queryPromise = this.executeQuery(query);
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
      });
      
      return await Promise.race([queryPromise, timeoutPromise]);
    } finally {
      dns.setServers(originalServers);
    }
  }

  private async executeQuery(query: DNSQuery): Promise<any> {
    switch (query.type.toUpperCase()) {
      case 'A':
        return await this.resolveA(query.domain);
      case 'AAAA':
        return await this.resolveAAAA(query.domain);
      case 'TXT':
        return await this.resolveTXT(query.domain);
      case 'MX':
        return await this.resolveMX(query.domain);
      default:
        throw new Error(`Unsupported query type: ${query.type}`);
    }
  }

  async queryDNSRaw(query: DNSQuery, timeoutMs: number = 5000): Promise<DNSResponse> {
    const startTime = Date.now();
    
    return new Promise((resolve) => {
      const client = dgram.createSocket('udp4');
      let isResolved = false;
      
      const packet = dnsPacket.encode({
        type: 'query',
        id: Math.floor(Math.random() * 65536),
        flags: dnsPacket.RECURSION_DESIRED,
        questions: [{
          type: query.type.toUpperCase() as any,
          name: query.domain
        }]
      });

      const timeout = setTimeout(() => {
        if (!isResolved) {
          isResolved = true;
          client.close();
          resolve({
            query,
            success: false,
            responseTime: Date.now() - startTime,
            error: 'TIMEOUT',
            responseCode: 'TIMEOUT'
          });
        }
      }, timeoutMs);

      client.on('message', (msg) => {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timeout);
          client.close();
          
          try {
            const response = dnsPacket.decode(msg);
            const responseTime = Date.now() - startTime;
            
            // dns-packet では response.rcode で直接アクセス可能
            const rcode = (response as any).rcode ?? 0;
            const hasAnswers = Boolean(response.answers && response.answers.length > 0);
            
            // rcode が文字列の場合は数値に変換
            const rcodeNum = typeof rcode === 'string' && rcode === 'NOERROR' ? 0 : 
                            typeof rcode === 'number' ? rcode : 0;
            
            // デバッグ用: レスポンス構造をログ出力
            if (process.env.DEBUG_DNS) {
              console.log('DNS Response Debug:', {
                rcode,
                rcodeNum,
                hasAnswers,
                answersLength: response.answers?.length || 0,
                questions: response.questions?.length || 0,
                responseStructure: Object.keys(response)
              });
            }
            
            resolve({
              query,
              success: rcodeNum === 0 && hasAnswers,
              responseTime,
              responseCode: this.getRCodeName(rcodeNum),
              rcode: rcodeNum
            });
          } catch (error) {
            resolve({
              query,
              success: false,
              responseTime: Date.now() - startTime,
              error: error instanceof Error ? error.message : String(error),
              responseCode: 'FORMERR'
            });
          }
        }
      });

      client.on('error', (error) => {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timeout);
          client.close();
          resolve({
            query,
            success: false,
            responseTime: Date.now() - startTime,
            error: error.message,
            responseCode: 'SERVFAIL'
          });
        }
      });

      client.send(packet, 53, query.server);
    });
  }

  private getErrorCode(errorMessage: string): string {
    if (errorMessage.includes('TIMEOUT')) return 'TIMEOUT';
    if (errorMessage.includes('NXDOMAIN')) return 'NXDOMAIN';
    if (errorMessage.includes('SERVFAIL')) return 'SERVFAIL';
    if (errorMessage.includes('REFUSED')) return 'REFUSED';
    return 'UNKNOWN';
  }

  private getRCodeName(rcode: number): string {
    const codes: { [key: number]: string } = {
      0: 'NOERROR',
      1: 'FORMERR',
      2: 'SERVFAIL',
      3: 'NXDOMAIN',
      4: 'NOTIMP',
      5: 'REFUSED',
      6: 'YXDOMAIN',
      7: 'YXRRSET',
      8: 'NXRRSET',
      9: 'NOTAUTH',
      10: 'NOTZONE'
    };
    return codes[rcode] || `RCODE_${rcode}`;
  }
}