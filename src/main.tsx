import { render } from 'preact';
import { App } from './ui/controller';
import { Root } from './ui/Root';
import './styles.css';

const app = new App();
render(<Root app={app} />, document.getElementById('app')!);

// Handy for debugging from the browser console.
(window as unknown as { trafficApp: App }).trafficApp = app;
