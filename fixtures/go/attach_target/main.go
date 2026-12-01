package main

import (
	"fmt"
	"os"
	"time"
)

func compute(a, b int) int {
	total := a + b
	return total
}

func main() {
	fmt.Printf("READY %d\n", os.Getpid())
	for i := 0; i < 1000; i++ {
		value := compute(2, 3)
		fmt.Println("tick", i, value)
		time.Sleep(50 * time.Millisecond)
	}
}
