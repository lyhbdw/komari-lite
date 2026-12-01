package messageSender

import (
	"encoding/json"
	"fmt"

	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

func LoadProvider(name string, addition string) error {
	constructor, exists := factory.GetConstructor(name)
	if !exists {
		return fmt.Errorf("message sender provider not found: %s", name)
	}

	provider := constructor()
	err := json.Unmarshal([]byte(addition), provider.GetConfiguration())
	if err != nil {
		_ = provider.Destroy()
		return fmt.Errorf("failed to load config for provider %s: %w", name, err)
	}
	if err := provider.Init(); err != nil {
		_ = provider.Destroy()
		return fmt.Errorf("failed to initialize provider %s: %w", name, err)
	}
	if old := replaceProvider(provider); old != nil {
		_ = old.Destroy()
	}
	return nil
}
