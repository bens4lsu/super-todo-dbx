import { ListChecks } from 'lucide-react';
import { BoardPage } from './pages/BoardPage';

export default function App() {
  return (
    <div className="h-screen flex flex-col bg-background">
      <header className="shrink-0 border-b px-4 md:px-6 py-3 flex items-center gap-2">
        <ListChecks className="h-5 w-5 text-primary" />
        <h1 className="text-lg font-semibold text-foreground">super-todo</h1>
        <span className="ml-auto text-xs text-muted-foreground hidden md:block">
          Tasks · Lakebase (ShipsLogDB)
        </span>
      </header>
      <main className="flex-1 min-h-0 min-w-0 p-4 md:p-6 overflow-y-auto">
        <BoardPage />
      </main>
    </div>
  );
}
