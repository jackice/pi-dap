package main

import "fmt"

func compute(a, b int) int {
	total := a + b
	return total
}

func main() {
	value := compute(2, 3)
	fmt.Printf("result=%d\n", value)
}
