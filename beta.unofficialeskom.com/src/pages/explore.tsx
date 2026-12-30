import type {ReactNode} from 'react';
import Layout from '@theme/Layout';
import BrowserOnly from '@docusaurus/BrowserOnly';

export default function ExplorePage(): ReactNode {
  return (
    <Layout title="Explore" description="Ask a question about South Africa's electricity supply and get a chart built from Eskom's published data">
      <BrowserOnly fallback={<div style={{padding: '2rem'}}>Loading…</div>}>
        {() => {
          const Explore = require('@site/src/components/Explore').default;
          return <Explore />;
        }}
      </BrowserOnly>
    </Layout>
  );
}
